import type { Logger } from 'pino';
import { env } from '@/shared/config';
import { prisma } from '@/shared/db';
import { logger } from '@/shared/logger';

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
export const DEFAULT_LOCK_TRANSACTION_TIMEOUT_MS = 120_000;
/** Maximum delay supported by Node timers (2^31 - 1 ms, ~24.8 days). */
const MAX_INTERVAL_MS = 2_147_483_647;
/** How long before the lock transaction timeout to abort the job signal. */
const MAX_LOCK_ABORT_BUFFER_MS = 5_000;

export type JobContext = {
  logger: Logger;
  signal: AbortSignal;
};

export type ScheduledJob = {
  name: string;
  intervalMs: number;
  run: (context: JobContext) => Promise<void> | void;
};

/**
 * Minimal slice of Prisma needed to acquire a transaction-scoped advisory lock.
 */
type AdvisoryLockTransaction = {
  $queryRaw: <T = unknown>(
    query: TemplateStringsArray,
    ...values: unknown[]
  ) => Promise<T>;
};

export type SchedulerDatabase = {
  $transaction: <T>(
    fn: (tx: AdvisoryLockTransaction) => Promise<T>,
    options?: { maxWait?: number; timeout?: number },
  ) => Promise<T>;
};

export type SchedulerOptions = {
  enabled?: boolean;
  db?: SchedulerDatabase;
  log?: Logger;
  shutdownTimeoutMs?: number;
  lockTransactionTimeoutMs?: number;
};

export type Scheduler = {
  registerJob: (job: ScheduledJob) => void;
  startScheduler: () => void;
  stopScheduler: () => Promise<void>;
};

type RegisteredJobState = {
  job: ScheduledJob;
  logger: Logger;
  timer: NodeJS.Timeout | null;
  isRunning: boolean;
  inFlight: Promise<void> | null;
};

function lockKeyFor(jobName: string): string {
  return `optitask:job:${jobName}`;
}

function lockAbortDelayMs(transactionTimeoutMs: number): number {
  const buffer = Math.min(
    MAX_LOCK_ABORT_BUFFER_MS,
    Math.floor(transactionTimeoutMs * 0.1),
  );
  return Math.max(0, transactionTimeoutMs - buffer);
}

/**
 * Creates an isolated in-process scheduler instance.
 *
 * Production code uses the module-level singleton exports (`registerJob`,
 * `startScheduler`, `stopScheduler`). Tests can construct multiple instances
 * against the same database to verify cross-instance advisory locking.
 */
export function createScheduler(options: SchedulerOptions = {}): Scheduler {
  const {
    enabled = env.SCHEDULER_ENABLED,
    log = logger,
    shutdownTimeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
    lockTransactionTimeoutMs = DEFAULT_LOCK_TRANSACTION_TIMEOUT_MS,
  } = options;
  const db: SchedulerDatabase = options.db ?? prisma;

  const jobs = new Map<string, RegisteredJobState>();
  let isStarted = false;
  let abortController: AbortController | null = null;

  function scheduleNext(state: RegisteredJobState): void {
    if (!isStarted || !enabled) return;
    if (state.timer) clearTimeout(state.timer);

    const timer = setTimeout(() => {
      state.timer = null;
      void executeTick(state);
    }, state.job.intervalMs);

    // Never hold the Node event loop open solely for a background timer.
    timer.unref?.();
    state.timer = timer;
  }

  async function runWithAdvisoryLock(
    state: RegisteredJobState,
    signal: AbortSignal,
  ): Promise<void> {
    const lockKey = lockKeyFor(state.job.name);

    await db.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<Array<{ locked: boolean }>>`
          SELECT pg_try_advisory_xact_lock(hashtext(${lockKey})) AS locked
        `;
        if (rows[0]?.locked !== true) {
          // Another instance holds the lock for this job; skip silently.
          return;
        }

        if (signal.aborted) return;

        // Abort the job before the transaction timeout expires, since Postgres
        // releases the xact lock automatically once the transaction ends.
        const runController = new AbortController();
        const onShutdownAbort = () => {
          runController.abort(signal.reason);
        };
        signal.addEventListener('abort', onShutdownAbort, { once: true });

        const abortDelayMs = lockAbortDelayMs(lockTransactionTimeoutMs);
        const lockTimeoutHandle = setTimeout(() => {
          state.logger.warn(
            { timeoutMs: lockTransactionTimeoutMs },
            'Aborting scheduled job before advisory lock transaction timeout',
          );
          runController.abort(
            new Error('Advisory lock transaction timeout approaching'),
          );
        }, abortDelayMs);
        lockTimeoutHandle.unref?.();

        try {
          state.logger.debug('Starting scheduled job');
          await state.job.run({
            logger: state.logger,
            signal: runController.signal,
          });
          state.logger.debug('Finished scheduled job');
        } finally {
          clearTimeout(lockTimeoutHandle);
          signal.removeEventListener('abort', onShutdownAbort);
        }
      },
      { maxWait: 5_000, timeout: lockTransactionTimeoutMs },
    );
  }

  async function executeTick(state: RegisteredJobState): Promise<void> {
    if (!isStarted || !abortController || abortController.signal.aborted) {
      return;
    }

    if (state.isRunning) {
      state.logger.debug(
        'Skipping scheduled job tick; previous run is still in progress',
      );
      scheduleNext(state);
      return;
    }

    const signal = abortController.signal;
    state.isRunning = true;

    const runPromise = (async () => {
      try {
        await runWithAdvisoryLock(state, signal);
      } catch (err: unknown) {
        state.logger.error({ err }, 'Scheduled job failed');
      } finally {
        state.isRunning = false;
        state.inFlight = null;
        scheduleNext(state);
      }
    })();

    state.inFlight = runPromise;
    await runPromise;
  }

  function registerJob(job: ScheduledJob): void {
    if (!job.name.trim()) {
      throw new Error('Scheduled job name must be a non-empty string');
    }
    if (
      !Number.isFinite(job.intervalMs) ||
      job.intervalMs <= 0 ||
      job.intervalMs > MAX_INTERVAL_MS
    ) {
      throw new Error(
        `Scheduled job "${job.name}" intervalMs must be a positive finite number <= ${MAX_INTERVAL_MS}`,
      );
    }
    if (jobs.has(job.name)) {
      throw new Error(`Scheduled job "${job.name}" is already registered`);
    }

    const state: RegisteredJobState = {
      job,
      logger: log.child({ job: job.name }),
      timer: null,
      isRunning: false,
      inFlight: null,
    };

    jobs.set(job.name, state);

    if (isStarted && enabled) {
      scheduleNext(state);
    }
  }

  function startScheduler(): void {
    if (!enabled) {
      log.info('Scheduler disabled by configuration');
      return;
    }
    if (isStarted) return;

    isStarted = true;
    abortController = new AbortController();

    for (const state of jobs.values()) {
      scheduleNext(state);
    }

    log.info({ jobCount: jobs.size }, 'Scheduler started');
  }

  async function stopScheduler(): Promise<void> {
    if (!isStarted) return;

    isStarted = false;
    abortController?.abort();

    for (const state of jobs.values()) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
    }

    const pending = [...jobs.values()]
      .map((state) => state.inFlight)
      .filter((promise): promise is Promise<void> => promise !== null);

    if (pending.length > 0) {
      let timeoutHandle: NodeJS.Timeout | undefined;
      const timedOut = new Promise<void>((resolve) => {
        timeoutHandle = setTimeout(() => {
          log.warn(
            { timeoutMs: shutdownTimeoutMs, pendingJobs: pending.length },
            'Timed out waiting for in-flight scheduled jobs to finish',
          );
          resolve();
        }, shutdownTimeoutMs);
      });

      await Promise.race([Promise.allSettled(pending), timedOut]);
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }

    abortController = null;
    log.info('Scheduler stopped');
  }

  return {
    registerJob,
    startScheduler,
    stopScheduler,
  };
}

const defaultScheduler = createScheduler();

export const registerJob = defaultScheduler.registerJob;
export const startScheduler = defaultScheduler.startScheduler;
export const stopScheduler = defaultScheduler.stopScheduler;
