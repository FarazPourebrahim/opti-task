import type { Logger } from 'pino';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { env, isTest } from '@/shared/config';
import { prisma } from '@/shared/db';
import { createScheduler } from './scheduler.js';
import type { SchedulerDatabase } from './scheduler.js';

type MockLogger = {
  logger: Logger;
  childLogger: Logger;
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  debug: ReturnType<typeof vi.fn>;
  child: ReturnType<typeof vi.fn>;
};

function createMockLogger(): MockLogger {
  const info = vi.fn();
  const warn = vi.fn();
  const error = vi.fn();
  const debug = vi.fn();
  const childLogger = { info, warn, error, debug } as unknown as Logger;
  const child = vi.fn(() => childLogger);
  const logger = { info, warn, error, debug, child } as unknown as Logger;

  return { logger, childLogger, info, warn, error, debug, child };
}

function createFakeDb(options?: {
  locked?: boolean | (() => boolean);
  transactionError?: Error;
  simulateTimeoutError?: Error;
}) {
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const transactionOptions: Array<{ maxWait?: number; timeout?: number }> = [];
  const lockedSetting = options?.locked ?? true;

  const db: SchedulerDatabase = {
    async $transaction(fn, txOptions) {
      if (txOptions) {
        transactionOptions.push(txOptions);
      }
      if (options?.transactionError) {
        throw options.transactionError;
      }

      const tx = {
        async $queryRaw<T = unknown>(
          query: TemplateStringsArray,
          ...values: unknown[]
        ): Promise<T> {
          const sql = query.join('?').replace(/\s+/g, ' ').trim();
          queries.push({ sql, values });

          if (sql.includes('pg_try_advisory_xact_lock')) {
            const locked =
              typeof lockedSetting === 'function'
                ? lockedSetting()
                : lockedSetting;
            return [{ locked }] as unknown as T;
          }

          throw new Error(`Unexpected query: ${sql}`);
        },
      };

      const timeoutMs = txOptions?.timeout;
      if (options?.simulateTimeoutError && timeoutMs !== undefined) {
        let timer: NodeJS.Timeout | undefined;
        try {
          return await Promise.race([
            fn(tx),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                reject(options.simulateTimeoutError);
              }, timeoutMs);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }

      return fn(tx);
    },
  };

  return { db, queries, transactionOptions };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('scheduler config', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.resetModules();
  });

  it('forces SCHEDULER_ENABLED to false in test environment', () => {
    expect(isTest).toBe(true);
    expect(env.SCHEDULER_ENABLED).toBe(false);
  });

  it('defaults to true outside test and parses explicit false/true strings', async () => {
    vi.resetModules();
    process.env.NODE_ENV = 'development';
    delete process.env.SCHEDULER_ENABLED;
    const devDefault = await import('@/shared/config/env.configs');
    expect(devDefault.env.SCHEDULER_ENABLED).toBe(true);

    vi.resetModules();
    process.env.NODE_ENV = 'development';
    process.env.SCHEDULER_ENABLED = 'FALSE';
    const devDisabled = await import('@/shared/config/env.configs');
    expect(devDisabled.env.SCHEDULER_ENABLED).toBe(false);

    vi.resetModules();
    process.env.NODE_ENV = 'test';
    process.env.SCHEDULER_ENABLED = 'true';
    const testForced = await import('@/shared/config/env.configs');
    expect(testForced.env.SCHEDULER_ENABLED).toBe(false);
  });

  it('rejects malformed SCHEDULER_ENABLED values', async () => {
    vi.resetModules();
    process.env.NODE_ENV = 'development';
    process.env.SCHEDULER_ENABLED = 'maybe';
    await expect(import('@/shared/config/env.configs')).rejects.toThrow(
      'SCHEDULER_ENABLED',
    );
  });
});

describe('createScheduler (unit)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('validates job registration', () => {
    const { db } = createFakeDb();
    const { logger } = createMockLogger();
    const scheduler = createScheduler({ enabled: true, db, log: logger });

    expect(() =>
      scheduler.registerJob({ name: '  ', intervalMs: 100, run: vi.fn() }),
    ).toThrow(/non-empty/);

    expect(() =>
      scheduler.registerJob({ name: 'bad', intervalMs: 0, run: vi.fn() }),
    ).toThrow(/positive finite/);

    expect(() =>
      scheduler.registerJob({
        name: 'too-long',
        intervalMs: 2_147_483_648,
        run: vi.fn(),
      }),
    ).toThrow(/2147483647/);

    expect(() =>
      scheduler.registerJob({
        name: 'max-valid',
        intervalMs: 2_147_483_647,
        run: vi.fn(),
      }),
    ).not.toThrow();

    scheduler.registerJob({ name: 'dup', intervalMs: 100, run: vi.fn() });
    expect(() =>
      scheduler.registerJob({ name: 'dup', intervalMs: 100, run: vi.fn() }),
    ).toThrow(/already registered/);
  });

  it('runs a registered job repeatedly at the configured interval with child logger and signal', async () => {
    vi.useFakeTimers();
    const { db, queries } = createFakeDb();
    const mockLog = createMockLogger();
    const scheduler = createScheduler({
      enabled: true,
      db,
      log: mockLog.logger,
    });

    const contexts: Array<{ logger: Logger; signal: AbortSignal }> = [];
    const run = vi.fn(async (ctx) => {
      contexts.push(ctx);
    });

    scheduler.registerJob({ name: 'reminders', intervalMs: 1_000, run });
    scheduler.startScheduler();
    // Second start is a no-op.
    scheduler.startScheduler();

    expect(mockLog.child).toHaveBeenCalledWith({ job: 'reminders' });
    expect(mockLog.info).toHaveBeenCalledWith(
      { jobCount: 1 },
      'Scheduler started',
    );
    expect(run).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(contexts[0]?.logger).toBe(mockLog.childLogger);
    expect(contexts[0]?.signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(run).toHaveBeenCalledTimes(2);

    // Every tick acquired the transaction-scoped advisory lock with a namespaced key.
    expect(queries).toHaveLength(2);
    expect(queries[0]?.sql).toContain('pg_try_advisory_xact_lock(hashtext(?))');
    expect(queries[0]?.values).toEqual(['optitask:job:reminders']);
    expect(queries[1]?.sql).toContain('pg_try_advisory_xact_lock(hashtext(?))');
    expect(queries[1]?.values).toEqual(['optitask:job:reminders']);
    // Child logger already carries `job`; individual calls must not duplicate it.
    expect(mockLog.debug).toHaveBeenCalledWith('Starting scheduled job');
    expect(mockLog.debug).toHaveBeenCalledWith('Finished scheduled job');

    await scheduler.stopScheduler();
    // Second stop is a no-op.
    await scheduler.stopScheduler();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(mockLog.info).toHaveBeenCalledWith('Scheduler stopped');
  });

  it('never overlaps a slow run with subsequent ticks', async () => {
    vi.useFakeTimers();
    const { db } = createFakeDb();
    const mockLog = createMockLogger();
    const scheduler = createScheduler({
      enabled: true,
      db,
      log: mockLog.logger,
    });

    const firstRun = deferred();
    let active = 0;
    let maxActive = 0;
    let calls = 0;

    scheduler.registerJob({
      name: 'slow',
      intervalMs: 100,
      run: async () => {
        calls += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (calls === 1) {
          await firstRun.promise;
        }
        active -= 1;
      },
    });

    scheduler.startScheduler();
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(1);

    // Several intervals elapse while run #1 is still in flight.
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toBe(1);
    expect(maxActive).toBe(1);

    firstRun.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(active).toBe(0);

    // Next tick runs only after the previous finishes plus intervalMs.
    await vi.advanceTimersByTimeAsync(99);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
    expect(maxActive).toBe(1);

    await scheduler.stopScheduler();
  });

  it('logs a throwing job once at error and keeps scheduling', async () => {
    vi.useFakeTimers();
    const { db, queries } = createFakeDb();
    const mockLog = createMockLogger();
    const scheduler = createScheduler({
      enabled: true,
      db,
      log: mockLog.logger,
    });

    const boom = new Error('boom');
    let calls = 0;
    scheduler.registerJob({
      name: 'flaky',
      intervalMs: 500,
      run: async () => {
        calls += 1;
        if (calls === 1) throw boom;
      },
    });

    scheduler.startScheduler();
    await vi.advanceTimersByTimeAsync(500);

    expect(calls).toBe(1);
    expect(mockLog.error).toHaveBeenCalledTimes(1);
    expect(mockLog.error).toHaveBeenCalledWith(
      { err: boom },
      'Scheduled job failed',
    );
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toContain('pg_try_advisory_xact_lock');

    // Keeps running on the next interval.
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toBe(2);

    await scheduler.stopScheduler();
  });

  it('skips silently when the advisory lock is not acquired', async () => {
    vi.useFakeTimers();
    const { db, queries } = createFakeDb({ locked: false });
    const mockLog = createMockLogger();
    const scheduler = createScheduler({
      enabled: true,
      db,
      log: mockLog.logger,
    });
    const run = vi.fn();

    scheduler.registerJob({ name: 'busy', intervalMs: 200, run });
    scheduler.startScheduler();
    await vi.advanceTimersByTimeAsync(200);

    expect(run).not.toHaveBeenCalled();
    expect(mockLog.error).not.toHaveBeenCalled();
    expect(mockLog.debug).not.toHaveBeenCalled();
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toContain('pg_try_advisory_xact_lock');

    await scheduler.stopScheduler();
  });

  it('logs DB errors during lock acquisition and continues scheduling', async () => {
    vi.useFakeTimers();
    const dbError = new Error('connection lost');
    const { db } = createFakeDb({ transactionError: dbError });
    const mockLog = createMockLogger();
    const scheduler = createScheduler({
      enabled: true,
      db,
      log: mockLog.logger,
    });
    const run = vi.fn();

    scheduler.registerJob({ name: 'db-down', intervalMs: 300, run });
    scheduler.startScheduler();
    await vi.advanceTimersByTimeAsync(300);

    expect(run).not.toHaveBeenCalled();
    expect(mockLog.error).toHaveBeenCalledWith(
      { err: dbError },
      'Scheduled job failed',
    );

    await scheduler.stopScheduler();
  });

  it('aborts a job before the transaction timeout and keeps scheduling after timeout', async () => {
    vi.useFakeTimers();
    const timeoutError = new Error('Transaction already closed');
    const { db, queries, transactionOptions } = createFakeDb({
      simulateTimeoutError: timeoutError,
    });
    const mockLog = createMockLogger();
    const scheduler = createScheduler({
      enabled: true,
      db,
      log: mockLog.logger,
      lockTransactionTimeoutMs: 120_000,
    });

    const stuckRun = deferred();
    let seenSignal: AbortSignal | undefined;
    let calls = 0;
    scheduler.registerJob({
      name: 'slow-timeout',
      intervalMs: 1_000,
      run: async ({ signal }) => {
        calls += 1;
        seenSignal = signal;
        if (calls === 1) {
          await stuckRun.promise;
        }
      },
    });

    scheduler.startScheduler();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toBe(1);
    expect(transactionOptions[0]?.timeout).toBe(120_000);
    expect(seenSignal?.aborted).toBe(false);

    // Signal stays open until 5s before the 120s transaction timeout.
    await vi.advanceTimersByTimeAsync(114_999);
    expect(seenSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(seenSignal?.aborted).toBe(true);
    expect(mockLog.warn).toHaveBeenCalledWith(
      { timeoutMs: 120_000 },
      'Aborting scheduled job before advisory lock transaction timeout',
    );

    // Job ignores abort and outlasts the transaction timeout.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mockLog.error).toHaveBeenCalledTimes(1);
    expect(mockLog.error).toHaveBeenCalledWith(
      { err: timeoutError },
      'Scheduled job failed',
    );
    // No session-level unlock query is ever issued.
    expect(queries.every((q) => q.sql.includes('pg_try_advisory_xact_lock'))).toBe(
      true,
    );

    // Next tick still runs cleanly after the failed transaction.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toBe(2);

    stuckRun.resolve();
    await scheduler.stopScheduler();
  });

  it('aborts in-flight jobs, waits for them, and schedules nothing after stop', async () => {
    vi.useFakeTimers();
    const { db } = createFakeDb();
    const mockLog = createMockLogger();
    const scheduler = createScheduler({
      enabled: true,
      db,
      log: mockLog.logger,
      shutdownTimeoutMs: 10_000,
    });

    const gate = deferred();
    let seenSignal: AbortSignal | undefined;
    let finished = false;
    const run = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
      seenSignal = signal;
      await gate.promise;
      finished = true;
    });

    scheduler.registerJob({ name: 'graceful', intervalMs: 200, run });
    scheduler.startScheduler();
    await vi.advanceTimersByTimeAsync(200);
    expect(run).toHaveBeenCalledTimes(1);

    const stopPromise = scheduler.stopScheduler();
    expect(seenSignal?.aborted).toBe(true);
    expect(finished).toBe(false);

    gate.resolve();
    await stopPromise;
    expect(finished).toBe(true);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('caps shutdown wait at shutdownTimeoutMs when a job ignores abort', async () => {
    vi.useFakeTimers();
    const { db } = createFakeDb();
    const mockLog = createMockLogger();
    const scheduler = createScheduler({
      enabled: true,
      db,
      log: mockLog.logger,
      shutdownTimeoutMs: 10_000,
    });

    const neverResolves = deferred();
    scheduler.registerJob({
      name: 'stuck',
      intervalMs: 100,
      run: () => neverResolves.promise,
    });

    scheduler.startScheduler();
    await vi.advanceTimersByTimeAsync(100);

    let stopped = false;
    const stopPromise = scheduler.stopScheduler().then(() => {
      stopped = true;
    });

    await vi.advanceTimersByTimeAsync(9_999);
    expect(stopped).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await stopPromise;
    expect(stopped).toBe(true);
    expect(mockLog.warn).toHaveBeenCalledWith(
      { timeoutMs: 10_000, pendingJobs: 1 },
      'Timed out waiting for in-flight scheduled jobs to finish',
    );

    // Clean up pending promise.
    neverResolves.resolve();
  });

  it('never runs any job when disabled', async () => {
    vi.useFakeTimers();
    const { db } = createFakeDb();
    const mockLog = createMockLogger();
    const scheduler = createScheduler({
      enabled: false,
      db,
      log: mockLog.logger,
    });
    const run = vi.fn();

    scheduler.registerJob({ name: 'disabled-job', intervalMs: 100, run });
    scheduler.startScheduler();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(run).not.toHaveBeenCalled();
    expect(mockLog.info).toHaveBeenCalledWith(
      'Scheduler disabled by configuration',
    );

    await scheduler.stopScheduler();
  });

  it('schedules jobs registered after startScheduler()', async () => {
    vi.useFakeTimers();
    const { db } = createFakeDb();
    const mockLog = createMockLogger();
    const scheduler = createScheduler({
      enabled: true,
      db,
      log: mockLog.logger,
    });
    const run = vi.fn();

    scheduler.startScheduler();
    scheduler.registerJob({ name: 'late', intervalMs: 250, run });

    await vi.advanceTimersByTimeAsync(250);
    expect(run).toHaveBeenCalledTimes(1);

    await scheduler.stopScheduler();
  });
});

describe('createScheduler (Postgres advisory lock integration)', () => {
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('prevents two scheduler instances on the same database from running the same job concurrently', async () => {
    // Fail fast with the real Prisma error when DATABASE_URL is missing or unreachable.
    await prisma.$queryRaw`SELECT 1`;

    const jobName = `scheduler-lock-test-${Date.now()}`;
    const mockLogA = createMockLogger();
    const mockLogB = createMockLogger();

    const schedulerA = createScheduler({
      enabled: true,
      db: prisma,
      log: mockLogA.logger,
    });
    const schedulerB = createScheduler({
      enabled: true,
      db: prisma,
      log: mockLogB.logger,
    });

    const firstStarted = deferred();
    const releaseFirst = deferred();
    let active = 0;
    let maxActive = 0;
    const holders: string[] = [];

    schedulerA.registerJob({
      name: jobName,
      intervalMs: 40,
      run: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        holders.push('A');
        if (holders.length === 1) {
          firstStarted.resolve();
          await releaseFirst.promise;
        }
        active -= 1;
      },
    });

    schedulerB.registerJob({
      name: jobName,
      intervalMs: 40,
      run: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        holders.push('B');
        if (holders.length === 1) {
          firstStarted.resolve();
          await releaseFirst.promise;
        }
        active -= 1;
      },
    });

    schedulerA.startScheduler();
    schedulerB.startScheduler();

    try {
      // Wait for whichever instance acquires the lock first.
      await firstStarted.promise;

      // Give the other instance time to attempt several ticks while locked.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(maxActive).toBe(1);
      expect(holders).toHaveLength(1);

      // Release the lock and verify execution continues without errors.
      releaseFirst.resolve();
      await new Promise((resolve) => setTimeout(resolve, 150));
    } finally {
      releaseFirst.resolve();
      await Promise.all([
        schedulerA.stopScheduler(),
        schedulerB.stopScheduler(),
      ]);
    }

    expect(maxActive).toBe(1);
    expect(holders.length).toBeGreaterThanOrEqual(2);
    expect(mockLogA.error).not.toHaveBeenCalled();
    expect(mockLogB.error).not.toHaveBeenCalled();
  });
});
