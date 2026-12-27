import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonStore } from '../src/store';
import { RunQueue, RunQueueError } from '../src/runQueue';
import {
  UsageTracker,
  budgetWarningSchema,
  formatBudget,
  formatStats,
  usageRecordSchema,
  type BudgetSettings,
  type BudgetWarningNotice,
  type PriceTable,
} from '../src/usage';

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'usage-queue-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const PRICES: PriceTable = {
  'gpt-5': {
    inputPerMillionUsd: 2,
    cachedInputPerMillionUsd: 0.5,
    outputPerMillionUsd: 8,
  },
  unit: {
    inputPerMillionUsd: 1,
    cachedInputPerMillionUsd: 1,
    outputPerMillionUsd: 1,
  },
};

type TrackerHarness = {
  tracker: UsageTracker;
  dir: string;
  paths: { usage: string; warnings: string };
  clockState: { now: number };
  notices: BudgetWarningNotice[];
};

function createHarness(
  options: {
    dir?: string;
    clockState?: { now: number };
    notices?: BudgetWarningNotice[];
    budgets?: BudgetSettings;
    defaultReserveUsd?: number;
    notify?: (notice: BudgetWarningNotice) => void | Promise<void>;
  } = {},
): TrackerHarness {
  const dir = options.dir ?? tempDir();
  const paths = {
    usage: join(dir, 'usage.json'),
    warnings: join(dir, 'warnings.json'),
  };
  const store = new JsonStore({
    name: 'usage',
    filePath: paths.usage,
    schema: usageRecordSchema,
  });
  const warningStore = new JsonStore({
    name: 'budget-warnings',
    filePath: paths.warnings,
    schema: budgetWarningSchema,
  });
  const clockState = options.clockState ?? { now: Date.parse('2026-12-10T12:00:00Z') };
  const notices = options.notices ?? [];
  const notify =
    options.notify ??
    ((notice: BudgetWarningNotice) => {
      notices.push(notice);
    });
  const tracker = new UsageTracker({
    store,
    warningStore,
    prices: PRICES,
    clock: () => clockState.now,
    budgets: options.budgets,
    defaultReserveUsd: options.defaultReserveUsd ?? 1,
    notify,
  });
  return { tracker, dir, paths, clockState, notices };
}

const baseRecord = {
  runId: 'run-1',
  userId: 'U1',
  channelId: 'C1',
  threadTs: '100.1',
  model: 'unit',
  credentialKind: 'api_key' as 'api_key' | 'chatgpt',
  inputTokens: 1_000_000,
  cachedInputTokens: 0,
  outputTokens: 0,
};

function usageInput(
  runId: string,
  usd: number,
  overrides: Partial<typeof baseRecord> = {},
) {
  return {
    ...baseRecord,
    ...overrides,
    runId,
    inputTokens: overrides.inputTokens ?? Math.round(usd * 1_000_000),
  };
}

describe('UsageTracker', () => {
  test('records durably and idempotently by run id', async () => {
    const harness = createHarness({ budgets: { personalMonthlyUsd: 100 } });

    const first = await harness.tracker.recordUsage({
      ...baseRecord,
      runId: 'run-cost',
      model: 'gpt-5',
      inputTokens: 1_000_000,
      cachedInputTokens: 250_000,
      outputTokens: 500_000,
    });
    expect(first.duplicate).toBe(false);
    expect(first.record.estimatedUsd).toBeCloseTo(5.625, 10);
    expect(first.record.ts).toBe(harness.clockState.now);

    const duplicate = await harness.tracker.recordUsage({
      ...baseRecord,
      runId: 'run-cost',
      model: 'unit',
      inputTokens: 9_000_000,
      cachedInputTokens: 0,
      outputTokens: 0,
    });
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.record.inputTokens).toBe(1_000_000);
    expect(duplicate.record.estimatedUsd).toBeCloseTo(5.625, 10);
    expect(duplicate.warnings).toEqual([]);

    await harness.tracker.recordUsage({
      ...baseRecord,
      runId: 'run-notional',
      model: 'unit',
      credentialKind: 'chatgpt',
      inputTokens: 2_000_000,
    });

    // Reload from disk to prove durability and unchanged counting.
    const reloaded = createHarness({
      dir: harness.dir,
      clockState: harness.clockState,
      notices: harness.notices,
      budgets: { personalMonthlyUsd: 100 },
    });
    const stats = reloaded.tracker.getStats('U1');
    expect(stats.allTime.user.runs).toBe(2);
    expect(stats.allTime.user.pricedRuns).toBe(2);
    expect(stats.allTime.user.apiEstimatedUsd).toBeCloseTo(5.625, 10);
    expect(stats.allTime.user.notionalEstimatedUsd).toBeCloseTo(2, 10);
    expect(stats.allTime.user.notionalRuns).toBe(1);
    expect(stats.allTime.user.estimatedUsd).toBeCloseTo(7.625, 10);

    const text = formatStats(stats);
    expect(text).toContain('notional');
    expect(text).toContain('ChatGPT plan');
    expect(text).toContain('$7.63');
  });

  test('labels ChatGPT plan usage as a notional estimate', async () => {
    const { tracker } = createHarness();
    await tracker.recordUsage({
      ...baseRecord,
      runId: 'run-sub',
      model: 'unit',
      credentialKind: 'chatgpt',
      inputTokens: 1_000_000,
    });
    const text = formatStats(tracker.getStats('U1'));
    expect(text).toContain('$1.00 notional estimate (ChatGPT plan)');
    expect(tracker.getStats('U1').allTime.user.apiEstimatedUsd).toBe(0);
  });

  test('unknown model pricing yields an unknown cost instead of zero', async () => {
    const { tracker } = createHarness();
    const recorded = await tracker.recordUsage({
      ...baseRecord,
      runId: 'run-unknown',
      model: 'mystery-model',
      inputTokens: 1_000_000,
    });
    expect(recorded.record.estimatedUsd).toBeNull();

    const stats = tracker.getStats('U1');
    expect(stats.allTime.user.runs).toBe(1);
    expect(stats.allTime.user.pricedRuns).toBe(0);
    expect(stats.allTime.user.unknownCostRuns).toBe(1);
    expect(stats.allTime.user.unknownModels).toEqual(['mystery-model']);
    const text = formatStats(stats);
    expect(text).toContain('cost unknown');
    expect(text).toContain('"mystery-model"');
    expect(text).not.toContain('$0.00');

    await tracker.recordUsage({
      ...baseRecord,
      runId: 'run-known',
      model: 'unit',
      inputTokens: 2_000_000,
    });
    const mixed = tracker.getStats('U1');
    expect(mixed.allTime.user.pricedRuns).toBe(1);
    expect(mixed.allTime.user.unknownCostRuns).toBe(1);
    expect(mixed.allTime.user.estimatedUsd).toBeCloseTo(2, 10);
    const mixedText = formatStats(mixed);
    expect(mixedText).toContain('~$2.00 est.');
    expect(mixedText).toContain('1 run cost unknown');
  });

  test('refuses unpriced models only when a budget applies, and charges unknown usage to the reservation', async () => {
    const noBudget = createHarness();
    const allowed = await noBudget.tracker.reserveBudget({
      runId: 'no-budget-run',
      userId: 'U1',
      channelId: 'C1',
      model: 'mystery-model',
    });
    expect(allowed.allowed).toBe(true);
    const recorded = await noBudget.tracker.recordUsage({
      ...baseRecord,
      runId: 'no-budget-run',
      model: 'mystery-model',
      inputTokens: 1_000_000,
    });
    expect(recorded.record.estimatedUsd).toBeNull();
    const stats = noBudget.tracker.getStats('U1');
    expect(stats.allTime.user.unknownCostRuns).toBe(1);
    expect(stats.allTime.user.unknownModels).toEqual(['mystery-model']);
    const text = formatStats(stats);
    expect(text).toContain('cost unknown');
    expect(text).toContain('"mystery-model"');
    expect(text).not.toContain('$0.00');

    const budgeted = createHarness({ budgets: { personalMonthlyUsd: 5 } });
    const refused = await budgeted.tracker.reserveBudget({
      runId: 'priced-run',
      userId: 'U1',
      channelId: 'C1',
      model: 'mystery-model',
    });
    expect(refused.allowed).toBe(false);
    if (!refused.allowed) {
      expect(refused.reason).toBe('unpriced_model');
      expect(refused.message).toContain('mystery-model');
      expect(refused.message).toContain('MODEL_PRICES');
    }
    await expect(
      budgeted.tracker.reserveBudget({
        runId: 'priced-run',
        userId: 'U1',
        channelId: 'C1',
        model: 'unit',
      }),
    ).resolves.toMatchObject({ allowed: true });
    const unpricedRelay = budgeted.tracker.checkRelayRequest({
      userId: 'U1',
      channelId: 'C1',
      route: '/responses',
      model: 'mystery-model',
    });
    expect(unpricedRelay.allowed).toBe(false);
    if (!unpricedRelay.allowed) {
      expect(unpricedRelay.message).toContain('mystery-model');
      expect(unpricedRelay.message).toContain('MODEL_PRICES');
    }
    expect(
      budgeted.tracker.checkRelayRequest({
        userId: 'U1',
        channelId: 'C1',
        route: '/models',
        model: undefined,
      }).allowed,
    ).toBe(true);

    const unknown = await budgeted.tracker.recordUsage({
      ...baseRecord,
      runId: 'priced-run',
      model: 'unit',
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      unknown: true,
    });
    expect(unknown.record.estimatedUsd).toBeNull();
    expect(unknown.record.unknownUsage).toBe(true);
    expect(unknown.record.budgetChargeUsd).toBe(1);
    expect(
      budgeted.tracker.getBudgetStatus({ userId: 'U1', channelId: 'C1' })
        .personal.spentUsd,
    ).toBeCloseTo(1, 10);

    // An unpriced record written directly still charges the reservation, never zero.
    const direct = await budgeted.tracker.recordUsage({
      ...baseRecord,
      runId: 'direct-unpriced',
      model: 'mystery-model',
      inputTokens: 1_000_000,
    });
    expect(direct.record.estimatedUsd).toBeNull();
    expect(direct.record.budgetChargeUsd).toBe(1);

    const zeroReserve = createHarness({
      budgets: { personalMonthlyUsd: 5 },
      defaultReserveUsd: 0,
    });
    await zeroReserve.tracker.recordUsage({
      ...baseRecord,
      runId: 'zero-unknown',
      model: 'unit',
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      unknown: true,
    });
    const blockedUnknown = await zeroReserve.tracker.reserveBudget({
      runId: 'after-zero',
      userId: 'U1',
      channelId: 'C1',
      model: 'unit',
    });
    expect(blockedUnknown.allowed).toBe(false);
    if (!blockedUnknown.allowed) {
      expect(blockedUnknown.reason).toBe('unknown_usage');
    }

    const exhausted = createHarness({ budgets: { personalMonthlyUsd: 1 } });
    await exhausted.tracker.reserveBudget({
      runId: 'small-1',
      userId: 'U1',
      channelId: 'C1',
      reserveUsd: 1,
      model: 'unit',
    });
    await exhausted.tracker.recordUsage({
      ...baseRecord,
      runId: 'small-1',
      model: 'unit',
      inputTokens: 1_000_000,
    });
    const blocked = exhausted.tracker.checkRelayRequest({
      userId: 'U1',
      channelId: 'C1',
      route: '/responses',
      model: 'unit',
    });
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) expect(blocked.status).toBe(402);
  });

  test('stores multiple relay usage records for one run lease by recordId', async () => {
    const { tracker } = createHarness();
    await tracker.recordUsage({
      ...baseRecord,
      runId: 'run-multi',
      recordId: 'run-multi',
      inputTokens: 1_000,
    });
    await tracker.recordUsage({
      ...baseRecord,
      runId: 'run-multi',
      recordId: 'run-multi:1',
      inputTokens: 2_000,
    });
    const duplicate = await tracker.recordUsage({
      ...baseRecord,
      runId: 'run-multi',
      recordId: 'run-multi:1',
      inputTokens: 9_999,
    });
    expect(duplicate.duplicate).toBe(true);
    const stats = tracker.getStats('U1');
    expect(stats.allTime.user.runs).toBe(2);
    expect(stats.allTime.user.inputTokens).toBe(3_000);
  });

  test('computes today, last 7 days and all-time views per user and overall', async () => {
    const harness = createHarness();
    const { tracker, clockState } = harness;

    clockState.now = Date.parse('2026-12-03T10:00:00Z');
    await tracker.recordUsage(
      usageInput('run-old', 1, { userId: 'U1', inputTokens: 1_000_000 }),
    );

    clockState.now = Date.parse('2026-12-09T10:00:00Z');
    await tracker.recordUsage(
      usageInput('run-week', 1, { userId: 'U1', inputTokens: 2_000_000 }),
    );

    clockState.now = Date.parse('2026-12-10T09:00:00Z');
    await tracker.recordUsage(
      usageInput('run-today-u1', 1, { userId: 'U1', inputTokens: 3_000_000 }),
    );
    await tracker.recordUsage(
      usageInput('run-today-u2', 1, { userId: 'U2', inputTokens: 4_000_000 }),
    );

    clockState.now = Date.parse('2026-12-10T12:00:00Z');
    const stats = tracker.getStats('U1');

    expect(stats.today.user.runs).toBe(1);
    expect(stats.today.user.inputTokens).toBe(3_000_000);
    expect(stats.today.overall.runs).toBe(2);
    expect(stats.today.overall.inputTokens).toBe(7_000_000);

    expect(stats.last7Days.user.runs).toBe(2);
    expect(stats.last7Days.user.inputTokens).toBe(5_000_000);
    expect(stats.last7Days.overall.runs).toBe(3);
    expect(stats.last7Days.overall.inputTokens).toBe(9_000_000);

    expect(stats.allTime.user.runs).toBe(3);
    expect(stats.allTime.user.inputTokens).toBe(6_000_000);
    expect(stats.allTime.overall.runs).toBe(4);
    expect(stats.allTime.overall.inputTokens).toBe(10_000_000);

    const text = formatStats(stats);
    expect(text).toContain('today (2026-12-10 UTC)');
    expect(text).toContain('Last 7 days (through 2026-12-10 UTC)');
    expect(text).toContain('All time');
    expect(text).toContain('3,000,000 in');
  });

  test('warns once at 75% and 90%, resets budgets on month rollover', async () => {
    const clockState = { now: Date.parse('2026-01-31T23:00:00Z') };
    const harness = createHarness({
      clockState,
      budgets: { personalMonthlyUsd: 10 },
    });
    const { tracker, notices } = harness;

    const r1 = await tracker.recordUsage(usageInput('jan-1', 7.5, { userId: 'U1' }));
    expect(r1.warnings).toHaveLength(1);
    expect(r1.warnings[0]?.level).toBe(75);
    expect(r1.warnings[0]?.scope).toBe('personal');
    expect(r1.warnings[0]?.period).toBe('2026-01');
    expect(r1.warnings[0]?.text).toContain('75%');
    expect(r1.warnings[0]?.text).toContain('personal budget');

    const r2 = await tracker.recordUsage(usageInput('jan-2', 0.6, { userId: 'U1' }));
    expect(r2.warnings).toEqual([]);

    const r3 = await tracker.recordUsage(usageInput('jan-3', 1.0, { userId: 'U1' }));
    expect(r3.warnings).toHaveLength(1);
    expect(r3.warnings[0]?.level).toBe(90);

    const r4 = await tracker.recordUsage(usageInput('jan-4', 0.1, { userId: 'U1' }));
    expect(r4.warnings).toEqual([]);
    expect(notices.map((notice) => [notice.period, notice.level])).toEqual([
      ['2026-01', 75],
      ['2026-01', 90],
    ]);

    const blocked = await tracker.reserveBudget({
      runId: 'jan-over',
      userId: 'U1',
      channelId: 'C1',
      reserveUsd: 1,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.message).toContain('Monthly personal budget reached');
    expect(blocked.message).toContain('2026-02-01 (UTC)');
    expect(blocked.blockedBy[0]?.scope).toBe('personal');

    clockState.now = Date.parse('2026-02-01T00:00:01Z');
    const status = tracker.getBudgetStatus({ userId: 'U1', channelId: 'C1' });
    expect(status.period).toBe('2026-02');
    expect(status.personal.spentUsd).toBe(0);
    expect(status.personal.remainingUsd).toBe(10);

    const febReserve = await tracker.reserveBudget({
      runId: 'feb-reserve',
      userId: 'U1',
      channelId: 'C1',
      reserveUsd: 3,
    });
    expect(febReserve.allowed).toBe(true);
    expect(tracker.releaseBudget('feb-reserve')).toBe(true);
    expect(tracker.releaseBudget('feb-reserve')).toBe(false);

    const feb1 = await tracker.recordUsage(usageInput('feb-1', 7.5, { userId: 'U1' }));
    expect(feb1.warnings).toHaveLength(1);
    expect(feb1.warnings[0]?.level).toBe(75);
    expect(feb1.warnings[0]?.period).toBe('2026-02');
    const feb2 = await tracker.recordUsage(usageInput('feb-2', 1.5, { userId: 'U1' }));
    expect(feb2.warnings).toHaveLength(1);
    expect(feb2.warnings[0]?.level).toBe(90);
    expect(notices.map((notice) => [notice.period, notice.level])).toEqual([
      ['2026-01', 75],
      ['2026-01', 90],
      ['2026-02', 75],
      ['2026-02', 90],
    ]);
  });

  test('concurrent reservations cannot all pass the same budget check and release cleanly', async () => {
    const harness = createHarness({
      budgets: { personalMonthlyUsd: 10, channelMonthlyUsd: 100 },
    });
    const { tracker } = harness;

    const first = await tracker.reserveBudget({
      runId: 'run-a',
      userId: 'U1',
      channelId: 'C1',
      reserveUsd: 6,
    });
    const second = await tracker.reserveBudget({
      runId: 'run-b',
      userId: 'U1',
      channelId: 'C2',
      reserveUsd: 6,
    });
    expect(first.allowed).toBe(true);
    expect(second.allowed).toBe(false);
    if (!second.allowed) {
      expect(second.blockedBy).toHaveLength(1);
      expect(second.blockedBy[0]?.scope).toBe('personal');
      expect(second.blockedBy[0]?.reservedUsd).toBe(6);
      expect(second.message).toContain('Monthly personal budget reached');
    }

    // Re-reserving the same run id is idempotent and does not double count.
    const repeat = await tracker.reserveBudget({
      runId: 'run-a',
      userId: 'U1',
      channelId: 'C1',
      reserveUsd: 6,
    });
    expect(repeat.allowed).toBe(true);
    expect(
      (
        await tracker.reserveBudget({
          runId: 'run-c',
          userId: 'U1',
          channelId: 'C3',
          reserveUsd: 5,
        })
      ).allowed,
    ).toBe(false);

    expect(tracker.releaseBudget('run-a')).toBe(true);
    expect(tracker.releaseBudget('run-a')).toBe(false);
    const retried = await tracker.reserveBudget({
      runId: 'run-b',
      userId: 'U1',
      channelId: 'C2',
      reserveUsd: 6,
    });
    expect(retried.allowed).toBe(true);
    tracker.releaseBudget('run-b');

    // Channel budget is enforced across users.
    const channelHarness = createHarness({
      budgets: { channelMonthlyUsd: 10, personalMonthlyUsd: 100 },
    });
    const ch1 = await channelHarness.tracker.reserveBudget({
      runId: 'ch-1',
      userId: 'U1',
      channelId: 'C9',
      reserveUsd: 6,
    });
    const ch2 = await channelHarness.tracker.reserveBudget({
      runId: 'ch-2',
      userId: 'U2',
      channelId: 'C9',
      reserveUsd: 6,
    });
    expect(ch1.allowed).toBe(true);
    expect(ch2.allowed).toBe(false);
    if (!ch2.allowed) {
      expect(ch2.blockedBy.some((block) => block.scope === 'channel')).toBe(true);
      expect(ch2.message).toContain('Monthly channel budget reached');
    }
    channelHarness.tracker.releaseBudget('ch-1');
    expect(
      (
        await channelHarness.tracker.reserveBudget({
          runId: 'ch-2',
          userId: 'U2',
          channelId: 'C9',
          reserveUsd: 6,
        })
      ).allowed,
    ).toBe(true);
  });

  test('per-user and per-channel budget overrides and formatters', async () => {
    const harness = createHarness({
      budgets: {
        personalMonthlyUsd: 10,
        personalByUser: { U2: null },
        channelByChannel: { C2: 20 },
      },
    });
    const { tracker } = harness;
    await tracker.recordUsage(usageInput('run-1', 7, { userId: 'U1', channelId: 'C1' }));
    await tracker.reserveBudget({
      runId: 'run-res',
      userId: 'U1',
      channelId: 'C1',
      reserveUsd: 1,
    });

    const status = tracker.getBudgetStatus({ userId: 'U1', channelId: 'C1' });
    expect(status.personal.limitUsd).toBe(10);
    expect(status.personal.spentUsd).toBe(7);
    expect(status.personal.reservedUsd).toBe(1);
    expect(status.personal.remainingUsd).toBe(2);
    expect(status.personal.percentUsed).toBeCloseTo(80, 10);
    expect(status.channel.limitUsd).toBeNull();

    const text = formatBudget(status);
    expect(text).toContain('Personal: $7.00 of $10.00 spent');
    expect(text).toContain('$1.00 reserved');
    expect(text).toContain('80% used');
    expect(text).toContain('$2.00 remaining');
    expect(text).toContain('Channel: no monthly budget set');
    tracker.releaseBudget('run-res');

    // Override with null disables the personal budget; channel C2 has 20.
    const noPersonal = await tracker.reserveBudget({
      runId: 'run-u2',
      userId: 'U2',
      channelId: 'C3',
      reserveUsd: 1000,
    });
    expect(noPersonal.allowed).toBe(true);
    tracker.releaseBudget('run-u2');

    await tracker.recordUsage({
      ...baseRecord,
      runId: 'run-notional',
      userId: 'U2',
      channelId: 'C2',
      credentialKind: 'chatgpt',
      inputTokens: 2_000_000,
    });
    const notionalStatus = tracker.getBudgetStatus({ userId: 'U2', channelId: 'C2' });
    expect(notionalStatus.personal.limitUsd).toBeNull();
    expect(notionalStatus.channel.limitUsd).toBe(20);
    expect(notionalStatus.channel.spentUsd).toBe(2);
    const notionalText = formatBudget(notionalStatus);
    expect(notionalText).toContain('notional ChatGPT plan estimate');
  });

  test('formatters stay within Slack limits and neutralise mentions in model names', async () => {
    const { tracker } = createHarness();
    const hostileModel = `<!channel> <!here> <!everyone> <!subteam^S123|team> ${'x'.repeat(4000)}`;
    await tracker.recordUsage({
      ...baseRecord,
      runId: 'run-hostile',
      model: hostileModel,
      inputTokens: 1_000,
    });
    const text = formatStats(tracker.getStats('U1'));
    expect(text.length).toBeLessThanOrEqual(3000);
    expect(text).not.toContain('<!channel>');
    expect(text).not.toContain('<!here>');
    expect(text).not.toContain('<!everyone>');
    expect(text).not.toContain('<!subteam');
    expect(text).toContain('&lt;!channel&gt;');
  });
});

type Gate = {
  promise: Promise<void>;
  resolve: () => void;
  reject: (reason?: unknown) => void;
};

function deferred(): Gate {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await Promise.resolve();
  }
}

describe('RunQueue', () => {
  test('serializes runs in the same thread', async () => {
    const queue = new RunQueue({ maxConcurrent: 4, maxPerUser: 4, maxQueue: 10 });
    const gateA = deferred();
    const gateB = deferred();
    const started: string[] = [];

    const first = queue.enqueue(
      { userId: 'U1', threadKey: 'C1:1.0' },
      async () => {
        started.push('first');
        await gateA.promise;
        return 'first';
      },
    );
    const second = queue.enqueue(
      { userId: 'U1', threadKey: 'C1:1.0' },
      async () => {
        started.push('second');
        await gateB.promise;
        return 'second';
      },
    );

    await flushMicrotasks();
    expect(started).toEqual(['first']);
    expect(queue.getStatus()).toEqual({ active: 1, waiting: 1, draining: false });

    gateA.resolve();
    await expect(first).resolves.toBe('first');
    await flushMicrotasks();
    expect(started).toEqual(['first', 'second']);

    gateB.resolve();
    await expect(second).resolves.toBe('second');
    expect(queue.getStatus().active).toBe(0);
  });

  test('enforces global and per-user concurrency caps', async () => {
    const queue = new RunQueue({ maxConcurrent: 2, maxPerUser: 1, maxQueue: 10 });
    const gates = {
      a1: deferred(),
      a2: deferred(),
      b1: deferred(),
      c1: deferred(),
    };
    const started: string[] = [];

    const a1 = queue.enqueue({ userId: 'A', threadKey: 'ta1' }, async () => {
      started.push('a1');
      await gates.a1.promise;
    });
    const a2 = queue.enqueue({ userId: 'A', threadKey: 'ta2' }, async () => {
      started.push('a2');
      await gates.a2.promise;
    });
    const b1 = queue.enqueue({ userId: 'B', threadKey: 'tb1' }, async () => {
      started.push('b1');
      await gates.b1.promise;
    });
    const c1 = queue.enqueue({ userId: 'C', threadKey: 'tc1' }, async () => {
      started.push('c1');
      await gates.c1.promise;
    });

    await flushMicrotasks();
    expect(started).toEqual(['a1', 'b1']);
    expect(queue.getStatus()).toEqual({ active: 2, waiting: 2, draining: false });

    gates.a1.resolve();
    await a1;
    await flushMicrotasks();
    expect(started).toEqual(['a1', 'b1', 'a2']);

    gates.b1.resolve();
    await b1;
    await flushMicrotasks();
    expect(started).toEqual(['a1', 'b1', 'a2', 'c1']);

    gates.a2.resolve();
    gates.c1.resolve();
    await Promise.all([a2, c1]);
    expect(queue.getStatus()).toEqual({ active: 0, waiting: 0, draining: false });
  });

  test('orders waiting runs fairly between users', async () => {
    const queue = new RunQueue({ maxConcurrent: 1, maxPerUser: 2, maxQueue: 10 });
    const gates = new Map<string, Gate>();
    const started: string[] = [];

    function run(userId: string, name: string): Promise<void> {
      const gate = deferred();
      gates.set(name, gate);
      return queue.enqueue({ userId, threadKey: `${userId}:${name}` }, async () => {
        started.push(name);
        await gate.promise;
      });
    }

    const blocker = run('X', 'x1');
    const a1 = run('A', 'a1');
    const a2 = run('A', 'a2');
    const b1 = run('B', 'b1');
    const b2 = run('B', 'b2');
    const c1 = run('C', 'c1');
    await flushMicrotasks();
    expect(started).toEqual(['x1']);

    // Release in completion order: x1 -> a1 -> b1 -> c1 -> a2 -> b2.
    for (const name of ['x1', 'a1', 'b1', 'c1', 'a2', 'b2']) {
      const gate = gates.get(name);
      if (!gate) throw new Error(`missing gate ${name}`);
      gate.resolve();
      await flushMicrotasks();
    }
    await Promise.all([blocker, a1, a2, b1, b2, c1]);
    expect(started).toEqual(['x1', 'a1', 'b1', 'c1', 'a2', 'b2']);
  });

  test('rejects when the queue is full but accepts immediate starts', async () => {
    const queue = new RunQueue({ maxConcurrent: 1, maxPerUser: 1, maxQueue: 2 });
    const gate = deferred();
    const first = queue.enqueue({ userId: 'A', threadKey: 't1' }, async () => {
      await gate.promise;
    });
    await flushMicrotasks();

    const second = queue.enqueue({ userId: 'B', threadKey: 't2' }, async () => 'b');
    const third = queue.enqueue({ userId: 'C', threadKey: 't3' }, async () => 'c');
    const rejected = queue.enqueue({ userId: 'D', threadKey: 't4' }, async () => 'd');
    await expect(rejected).rejects.toMatchObject({ code: 'queue_full' });
    expect(queue.getStatus().waiting).toBe(2);

    gate.resolve();
    await Promise.all([first, second, third]);
    await expect(
      queue.enqueue({ userId: 'D', threadKey: 't5' }, async () => 'd'),
    ).resolves.toBe('d');
  });

  test('cancels waiters while queued and reports positions', async () => {
    const queue = new RunQueue({ maxConcurrent: 1, maxPerUser: 1, maxQueue: 10 });
    const gate = deferred();
    const active = queue.enqueue({ userId: 'X', threadKey: 'tx' }, async () => {
      await gate.promise;
      return 'x';
    });
    await flushMicrotasks();

    const controllerB = new AbortController();
    const positionsB: Array<number | null> = [];
    const positionsC: Array<number | null> = [];
    const b = queue.enqueue(
      { userId: 'B', threadKey: 'tb', signal: controllerB.signal, onPosition: (p) => positionsB.push(p) },
      async () => 'b',
    );
    const c = queue.enqueue(
      { userId: 'C', threadKey: 'tc', onPosition: (p) => positionsC.push(p) },
      async () => 'c',
    );
    expect(positionsB).toEqual([1]);
    expect(positionsC).toEqual([2]);

    controllerB.abort();
    await expect(b).rejects.toMatchObject({ code: 'cancelled' });
    await flushMicrotasks();
    expect(positionsB).toEqual([1, null]);
    expect(positionsC).toEqual([2, 1]);
    expect(queue.getStatus()).toEqual({ active: 1, waiting: 1, draining: false });

    const preAborted = new AbortController();
    preAborted.abort();
    const rejected = queue.enqueue(
      { userId: 'Z', threadKey: 'tz', signal: preAborted.signal },
      async () => 'z',
    );
    await expect(rejected).rejects.toBeInstanceOf(RunQueueError);
    await expect(rejected).rejects.toMatchObject({ code: 'cancelled' });
    expect(queue.getStatus().waiting).toBe(1);

    gate.resolve();
    await active;
    await flushMicrotasks();
    expect(positionsC).toEqual([2, 1, null]);
    await expect(c).resolves.toBe('c');
  });

  test('releases exactly one slot even after exceptions', async () => {
    const queue = new RunQueue({ maxConcurrent: 1, maxPerUser: 1, maxQueue: 10 });
    const boom = queue.enqueue({ userId: 'A', threadKey: 't1' }, async () => {
      throw new Error('boom');
    });
    const after = queue.enqueue({ userId: 'B', threadKey: 't2' }, async () => 'after');

    await expect(boom).rejects.toThrow('boom');
    await expect(after).resolves.toBe('after');
    expect(queue.getStatus()).toEqual({ active: 0, waiting: 0, draining: false });

    // A subsequent run still gets the single global slot.
    await expect(
      queue.enqueue({ userId: 'C', threadKey: 't3' }, async () => 'next'),
    ).resolves.toBe('next');
    expect(queue.getStatus().active).toBe(0);
  });

  test('drain waits for queued and running work and rejects new runs', async () => {
    const queue = new RunQueue({ maxConcurrent: 1, maxPerUser: 1, maxQueue: 10 });
    const gate1 = deferred();
    const gate2 = deferred();
    const started: string[] = [];

    const first = queue.enqueue({ userId: 'A', threadKey: 't1' }, async () => {
      started.push('first');
      await gate1.promise;
    });
    const second = queue.enqueue({ userId: 'B', threadKey: 't2' }, async () => {
      started.push('second');
      await gate2.promise;
    });
    await flushMicrotasks();

    let drained = false;
    const draining = queue.drain().then(() => {
      drained = true;
    });
    expect(queue.getStatus().draining).toBe(true);
    await expect(
      queue.enqueue({ userId: 'C', threadKey: 't3' }, async () => 'c'),
    ).rejects.toMatchObject({ code: 'draining' });

    await flushMicrotasks();
    expect(drained).toBe(false);

    gate1.resolve();
    await first;
    await flushMicrotasks();
    expect(started).toEqual(['first', 'second']);
    expect(drained).toBe(false);

    gate2.resolve();
    await second;
    await draining;
    expect(drained).toBe(true);
    expect(queue.getStatus()).toEqual({ active: 0, waiting: 0, draining: true });
    await expect(
      queue.enqueue({ userId: 'D', threadKey: 't4' }, async () => 'd'),
    ).rejects.toMatchObject({ code: 'draining' });

    const empty = new RunQueue({ maxConcurrent: 1, maxPerUser: 1, maxQueue: 0 });
    await expect(empty.drain()).resolves.toBeUndefined();
  });
});
