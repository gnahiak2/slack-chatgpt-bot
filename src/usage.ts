import { z } from 'zod';

const DAY_MS = 86_400_000;

export const usageRecordSchema = z.object({
  runId: z.string().min(1),
  userId: z.string().min(1),
  channelId: z.string().min(1),
  threadTs: z.string(),
  model: z.string().min(1),
  credentialKind: z.enum(['api_key', 'chatgpt']),
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  /** Estimated USD; null when the model has no price in the injected table. */
  estimatedUsd: z.number().finite().nonnegative().nullable(),
  /** True when a request finished or was interrupted without token usage. */
  unknownUsage: z.boolean().optional(),
  /** Conservative USD charged against budgets for an unknown-cost record. */
  budgetChargeUsd: z.number().finite().nonnegative().optional(),
  ts: z.number().finite(),
});

export type UsageRecord = z.infer<typeof usageRecordSchema>;

export const budgetWarningSchema = z.object({
  period: z.string(),
  scope: z.enum(['personal', 'channel']),
  targetId: z.string(),
  level: z.union([z.literal(75), z.literal(90)]),
  spentUsd: z.number().nonnegative(),
  limitUsd: z.number().nonnegative(),
  sentAt: z.number().finite(),
});

export type BudgetWarningRecord = z.infer<typeof budgetWarningSchema>;

/** Minimal persistence contract satisfied by JsonStore<UsageRecord>, keyed by run id. */
export interface UsageRecordStore {
  get(key: string): UsageRecord | undefined;
  update(
    key: string,
    updater: (current: UsageRecord | undefined) => UsageRecord | Promise<UsageRecord>,
  ): Promise<UsageRecord>;
  snapshot(): Record<string, UsageRecord>;
}

/** Minimal persistence contract satisfied by JsonStore<BudgetWarningRecord>. */
export interface BudgetWarningStore {
  get(key: string): BudgetWarningRecord | undefined;
  update(
    key: string,
    updater: (
      current: BudgetWarningRecord | undefined,
    ) => BudgetWarningRecord | Promise<BudgetWarningRecord>,
  ): Promise<BudgetWarningRecord>;
  delete(key: string): Promise<boolean>;
}

export type ModelPrice = {
  /** USD per million uncached input tokens. */
  inputPerMillionUsd: number;
  /** USD per million cached input tokens. */
  cachedInputPerMillionUsd: number;
  /** USD per million output tokens. */
  outputPerMillionUsd: number;
};

export type PriceTable = Readonly<Record<string, ModelPrice>>;

export type BudgetSettings = {
  /** Default monthly personal budget in USD. Omitted means no personal budget. */
  personalMonthlyUsd?: number;
  /** Default monthly channel budget in USD. Omitted means no channel budget. */
  channelMonthlyUsd?: number;
  /** Per-user override; null disables the personal budget for that user. */
  personalByUser?: Readonly<Record<string, number | null>>;
  /** Per-channel override; null disables the channel budget for that channel. */
  channelByChannel?: Readonly<Record<string, number | null>>;
};

export type RecordUsageInput = {
  runId: string;
  /** Storage key for this record; defaults to runId. */
  recordId?: string;
  userId: string;
  channelId: string;
  threadTs: string;
  model: string;
  credentialKind: 'api_key' | 'chatgpt';
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** When true, no token usage was captured for the request. */
  unknown?: boolean;
};

export type BudgetWarningNotice = {
  kind: 'budget_warning';
  level: 75 | 90;
  scope: 'personal' | 'channel';
  targetId: string;
  channelId: string;
  userId: string;
  period: string;
  spentUsd: number;
  limitUsd: number;
  percent: number;
  text: string;
};

export type RecordUsageResult = {
  record: UsageRecord;
  duplicate: boolean;
  warnings: BudgetWarningNotice[];
};

export type BudgetReservation = {
  readonly runId: string;
  readonly userId: string;
  readonly channelId: string;
  readonly period: string;
  readonly amountUsd: number;
};

export type BudgetReserveInput = {
  runId: string;
  userId: string;
  channelId: string;
  /** Amount to reserve against both budgets; defaults to the configured default. */
  reserveUsd?: number;
  /** Model to price-check when a budget applies. */
  model?: string;
};

export type BudgetBlock = {
  scope: 'personal' | 'channel';
  targetId: string;
  period: string;
  limitUsd: number;
  spentUsd: number;
  reservedUsd: number;
  requestedUsd: number;
  message: string;
};

export type BudgetReserveResult =
  | {
      allowed: true;
      reservation: BudgetReservation;
      blockedBy: [];
      warnings: BudgetWarningNotice[];
      message: null;
    }
  | {
      allowed: false;
      reservation: null;
      blockedBy: BudgetBlock[];
      warnings: [];
      message: string;
      reason?: 'budget' | 'unpriced_model' | 'unknown_usage';
    };

export type RelayUsageCheckResult =
  | { allowed: true }
  | {
      allowed: false;
      status: number;
      type: string;
      message: string;
    };

export type BudgetScopeStatus = {
  scope: 'personal' | 'channel';
  targetId: string;
  period: string;
  limitUsd: number | null;
  spentUsd: number;
  reservedUsd: number;
  /** Budget still available after recorded spend and active reservations. */
  remainingUsd: number | null;
  percentUsed: number | null;
  notionalUsd: number;
  unknownCostRuns: number;
};

export type BudgetStatus = {
  period: string;
  generatedAt: number;
  personal: BudgetScopeStatus;
  channel: BudgetScopeStatus;
};

export type UsageView = {
  runs: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** Runs that had a price in the injected table. */
  pricedRuns: number;
  unknownCostRuns: number;
  unknownModels: string[];
  /** Estimated USD of all priced runs (API key and notional ChatGPT plan). */
  estimatedUsd: number;
  apiEstimatedUsd: number;
  /** Estimated USD of ChatGPT plan runs; notional, not an API charge. */
  notionalEstimatedUsd: number;
  notionalRuns: number;
};

export type UsagePeriodPair = {
  user: UsageView;
  overall: UsageView;
};

export type UsageStats = {
  generatedAt: number;
  period: string;
  today: UsagePeriodPair;
  last7Days: UsagePeriodPair;
  allTime: UsagePeriodPair;
};

export type UsageDeps = {
  store: UsageRecordStore;
  warningStore: BudgetWarningStore;
  prices: PriceTable;
  clock: () => number;
  budgets?: BudgetSettings;
  /** Called when a budget warning is delivered. Warnings are claimed durably first. */
  notify?: (notice: BudgetWarningNotice) => void | Promise<void>;
  /** Reservation used when a caller does not supply one. Defaults to 1 USD. */
  defaultReserveUsd?: number;
};

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

export function utcDayKey(ts: number): string {
  const date = new Date(ts);
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

export function utcMonthKey(ts: number): string {
  const date = new Date(ts);
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}`;
}

function dayStartMs(ts: number): number {
  return Math.floor(ts / DAY_MS) * DAY_MS;
}

function nextMonthLabel(period: string): string {
  const [yearText, monthText] = period.split('-');
  const year = Number(yearText);
  const month = Number(monthText);
  const date = new Date(Date.UTC(year, month, 1));
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-01 (UTC)`;
}

function escapeSlackText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function truncateSlackText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

const MAX_SECTION_CHARS = 3000;

function formatCount(value: number): string {
  return String(Math.trunc(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function formatUsd(amount: number): string {
  const abs = Math.abs(amount);
  const fixed = abs !== 0 && abs < 0.01 ? amount.toFixed(4) : amount.toFixed(2);
  return `$${fixed}`;
}

function emptyView(): UsageView {
  return {
    runs: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    pricedRuns: 0,
    unknownCostRuns: 0,
    unknownModels: [],
    estimatedUsd: 0,
    apiEstimatedUsd: 0,
    notionalEstimatedUsd: 0,
    notionalRuns: 0,
  };
}

function addRecordToView(view: UsageView, record: UsageRecord): void {
  view.runs += 1;
  view.inputTokens += record.inputTokens;
  view.cachedInputTokens += record.cachedInputTokens;
  view.outputTokens += record.outputTokens;
  if (record.estimatedUsd === null) {
    view.unknownCostRuns += 1;
    if (!view.unknownModels.includes(record.model)) {
      view.unknownModels.push(record.model);
    }
    return;
  }
  view.pricedRuns += 1;
  view.estimatedUsd += record.estimatedUsd;
  if (record.credentialKind === 'chatgpt') {
    view.notionalRuns += 1;
    view.notionalEstimatedUsd += record.estimatedUsd;
  } else {
    view.apiEstimatedUsd += record.estimatedUsd;
  }
}

type SpendBreakdown = {
  totalUsd: number;
  notionalUsd: number;
  unknownCostRuns: number;
  unknownUnchargedRuns: number;
};

function emptySpend(): SpendBreakdown {
  return { totalUsd: 0, notionalUsd: 0, unknownCostRuns: 0, unknownUnchargedRuns: 0 };
}

function addSpend(spend: SpendBreakdown, record: UsageRecord): void {
  if (record.estimatedUsd === null) {
    spend.unknownCostRuns += 1;
    const charge = record.budgetChargeUsd ?? 0;
    if (charge > 0) {
      spend.totalUsd += charge;
      if (record.credentialKind === 'chatgpt') {
        spend.notionalUsd += charge;
      }
    } else {
      spend.unknownUnchargedRuns += 1;
    }
    return;
  }
  spend.totalUsd += record.estimatedUsd;
  if (record.credentialKind === 'chatgpt') {
    spend.notionalUsd += record.estimatedUsd;
  }
}

function validateNonNegativeInt(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer`);
  }
}

function validateNonEmpty(value: string, name: string): void {
  if (value.trim().length === 0) {
    throw new RangeError(`${name} must not be empty`);
  }
}

function validateBudgetLimit(value: number | undefined, name: string): void {
  if (value === undefined) return;
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite non-negative number`);
  }
}

function resolveLimit(
  overrides: Readonly<Record<string, number | null>> | undefined,
  fallback: number | undefined,
  id: string,
): number | null {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, id)) {
    const value = overrides[id];
    return value === undefined || value === null ? null : value;
  }
  return fallback === undefined ? null : fallback;
}

function priceCost(
  price: ModelPrice,
  inputTokens: number,
  cachedInputTokens: number,
  outputTokens: number,
): number {
  // cachedInputTokens is the cached subset of inputTokens.
  const cached = Math.min(cachedInputTokens, inputTokens);
  const uncached = inputTokens - cached;
  return (
    (uncached * price.inputPerMillionUsd +
      cached * price.cachedInputPerMillionUsd +
      outputTokens * price.outputPerMillionUsd) /
    1_000_000
  );
}

function warningKey(
  period: string,
  scope: 'personal' | 'channel',
  targetId: string,
  level: 75 | 90,
): string {
  return `${period}:${scope}:${targetId}:${level}`;
}

function unpricedModelMessage(model: string): string {
  const shown = model.trim().length > 0 ? model : '(missing model)';
  return `Model "${escapeSlackText(shown)}" has no configured price. A monthly budget is active, so add this model to the MODEL_PRICES setting or disable the budget before using it.`;
}

function formatUnknownModels(models: readonly string[]): string {
  const shown = models.slice(0, 3).map((model) => `"${escapeSlackText(model)}"`);
  const extra = models.length - shown.length;
  return extra > 0 ? `${shown.join(', ')} +${extra} more` : shown.join(', ');
}

function formatView(view: UsageView): string {
  if (view.runs === 0) return 'no runs';
  const runs = `${formatCount(view.runs)} run${view.runs === 1 ? '' : 's'}`;
  const tokens = `${formatCount(view.inputTokens)} in (${formatCount(view.cachedInputTokens)} cached) / ${formatCount(view.outputTokens)} out`;

  const costParts: string[] = [];
  if (view.pricedRuns === 0 && view.unknownCostRuns > 0) {
    costParts.push(`cost unknown (${formatUnknownModels(view.unknownModels)})`);
  } else if (view.pricedRuns === 0) {
    costParts.push('no cost');
  } else {
    if (view.notionalRuns > 0 && view.apiEstimatedUsd === 0) {
      costParts.push(
        `${formatUsd(view.notionalEstimatedUsd)} notional estimate (ChatGPT plan)`,
      );
    } else if (view.notionalRuns > 0) {
      costParts.push(
        `~${formatUsd(view.estimatedUsd)} est. (incl. ${formatUsd(view.notionalEstimatedUsd)} notional estimate for ChatGPT plan)`,
      );
    } else {
      costParts.push(`~${formatUsd(view.apiEstimatedUsd)} est.`);
    }
    if (view.unknownCostRuns > 0) {
      costParts.push(
        `${formatCount(view.unknownCostRuns)} run${view.unknownCostRuns === 1 ? '' : 's'} cost unknown (${formatUnknownModels(view.unknownModels)})`,
      );
    }
  }
  return `${runs} · ${tokens} · ${costParts.join(' · ')}`;
}

export function formatStats(stats: UsageStats): string {
  const lines = [
    `*Usage — today (${utcDayKey(stats.generatedAt)} UTC)*`,
    `• You: ${formatView(stats.today.user)}`,
    `• Everyone: ${formatView(stats.today.overall)}`,
    '',
    `*Last 7 days (through ${utcDayKey(stats.generatedAt)} UTC)*`,
    `• You: ${formatView(stats.last7Days.user)}`,
    `• Everyone: ${formatView(stats.last7Days.overall)}`,
    '',
    '*All time*',
    `• You: ${formatView(stats.allTime.user)}`,
    `• Everyone: ${formatView(stats.allTime.overall)}`,
  ];
  return truncateSlackText(lines.join('\n'), MAX_SECTION_CHARS);
}

function formatBudgetScope(status: BudgetScopeStatus): string {
  const label = status.scope === 'personal' ? 'Personal' : 'Channel';
  if (status.limitUsd === null) {
    return `${label}: no monthly budget set (${formatUsd(status.spentUsd)} used this month)`;
  }
  const used = status.spentUsd + status.reservedUsd;
  const percent = status.limitUsd > 0 ? (used / status.limitUsd) * 100 : null;
  const parts = [
    `${formatUsd(status.spentUsd)} of ${formatUsd(status.limitUsd)} spent`,
  ];
  if (status.reservedUsd > 0) {
    parts.push(`${formatUsd(status.reservedUsd)} reserved`);
  }
  if (percent !== null) {
    parts.push(`${Math.round(percent)}% used`);
  }
  if (status.remainingUsd !== null) {
    parts.push(
      status.remainingUsd >= 0
        ? `${formatUsd(status.remainingUsd)} remaining`
        : `${formatUsd(-status.remainingUsd)} over budget`,
    );
  }
  if (status.notionalUsd > 0) {
    parts.push(
      `incl. ${formatUsd(status.notionalUsd)} notional ChatGPT plan estimate`,
    );
  }
  if (status.unknownCostRuns > 0) {
    parts.push(
      `${formatCount(status.unknownCostRuns)} run${status.unknownCostRuns === 1 ? '' : 's'} with unknown cost`,
    );
  }
  return `${label}: ${parts.join(' · ')}`;
}

export function formatBudget(status: BudgetStatus): string {
  const lines = [
    `*Monthly budget — ${status.period} (UTC)*`,
    `• ${formatBudgetScope(status.personal)}`,
    `• ${formatBudgetScope(status.channel)}`,
  ];
  return truncateSlackText(lines.join('\n'), MAX_SECTION_CHARS);
}

function formatBlocked(block: BudgetBlock): string {
  const label = block.scope === 'personal' ? 'personal' : 'channel';
  const reserved =
    block.reservedUsd > 0
      ? `, plus ${formatUsd(block.reservedUsd)} reserved by running requests`
      : '';
  const requirement =
    block.requestedUsd > 0
      ? `This run needs a ${formatUsd(block.requestedUsd)} reservation, which would exceed the limit.`
      : 'No budget remains for another run.';
  return `:no_entry: Monthly ${label} budget reached: ${formatUsd(block.spentUsd)} spent${reserved} of ${formatUsd(block.limitUsd)}. ${requirement} The budget resets on ${nextMonthLabel(block.period)}.`;
}

export class UsageTracker {
  private readonly store: UsageRecordStore;
  private readonly warningStore: BudgetWarningStore;
  private readonly prices: PriceTable;
  private readonly clock: () => number;
  private readonly budgets: BudgetSettings;
  private readonly notify: ((notice: BudgetWarningNotice) => void | Promise<void>) | undefined;
  private readonly defaultReserveUsd: number;
  private readonly reservations = new Map<string, BudgetReservation>();

  constructor(deps: UsageDeps) {
    this.store = deps.store;
    this.warningStore = deps.warningStore;
    this.prices = deps.prices;
    this.clock = deps.clock;
    this.budgets = deps.budgets ?? {};
    this.notify = deps.notify;
    const fallbackReserve = deps.defaultReserveUsd ?? 1;
    if (!Number.isFinite(fallbackReserve) || fallbackReserve < 0) {
      throw new RangeError('defaultReserveUsd must be a finite non-negative number');
    }
    this.defaultReserveUsd = fallbackReserve;
    validateBudgetLimit(this.budgets.personalMonthlyUsd, 'personalMonthlyUsd');
    validateBudgetLimit(this.budgets.channelMonthlyUsd, 'channelMonthlyUsd');
    for (const [id, limit] of Object.entries(this.budgets.personalByUser ?? {})) {
      if (limit !== null) validateBudgetLimit(limit, `personalByUser[${id}]`);
    }
    for (const [id, limit] of Object.entries(this.budgets.channelByChannel ?? {})) {
      if (limit !== null) validateBudgetLimit(limit, `channelByChannel[${id}]`);
    }
  }

  private estimateUsd(model: string, inputTokens: number, cachedInputTokens: number, outputTokens: number): number | null {
    const price = this.prices[model];
    if (!price) return null;
    return priceCost(price, inputTokens, cachedInputTokens, outputTokens);
  }

  async recordUsage(input: RecordUsageInput): Promise<RecordUsageResult> {
    validateNonEmpty(input.runId, 'runId');
    if (input.recordId !== undefined) validateNonEmpty(input.recordId, 'recordId');
    validateNonEmpty(input.userId, 'userId');
    validateNonEmpty(input.channelId, 'channelId');
    validateNonEmpty(input.model, 'model');
    validateNonNegativeInt(input.inputTokens, 'inputTokens');
    validateNonNegativeInt(input.cachedInputTokens, 'cachedInputTokens');
    validateNonNegativeInt(input.outputTokens, 'outputTokens');

    const now = this.clock();
    const unknownUsage = input.unknown === true;
    const estimatedUsd = unknownUsage
      ? null
      : this.estimateUsd(
          input.model,
          input.inputTokens,
          input.cachedInputTokens,
          input.outputTokens,
        );
    const budgetApplies =
      this.personalLimit(input.userId) !== null ||
      this.channelLimit(input.channelId) !== null;
    const reservation = this.reservations.get(input.runId);
    const reservationUsd =
      reservation && reservation.amountUsd > 0
        ? reservation.amountUsd
        : this.defaultReserveUsd;
    const budgetChargeUsd =
      estimatedUsd === null && budgetApplies && reservationUsd > 0
        ? reservationUsd
        : undefined;

    let duplicate = false;
    const recordKey = input.recordId ?? input.runId;
    const record = await this.store.update(recordKey, (current) => {
      if (current) {
        duplicate = true;
        return current;
      }
      duplicate = false;
      return {
        runId: input.runId,
        userId: input.userId,
        channelId: input.channelId,
        threadTs: input.threadTs,
        model: input.model,
        credentialKind: input.credentialKind,
        inputTokens: input.inputTokens,
        cachedInputTokens: input.cachedInputTokens,
        outputTokens: input.outputTokens,
        estimatedUsd,
        ...(unknownUsage ? { unknownUsage: true } : {}),
        ...(budgetChargeUsd === undefined ? {} : { budgetChargeUsd }),
        ts: now,
      };
    });
    if (duplicate) {
      return { record, duplicate: true, warnings: [] };
    }

    const period = utcMonthKey(now);
    const spend = this.computeSpend(this.store.snapshot(), period);
    const warnings = await this.maybeWarn({
      userId: record.userId,
      channelId: record.channelId,
      period,
      personal: {
        limitUsd: this.personalLimit(record.userId),
        spend: spend.personalFor(record.userId),
      },
      channel: {
        limitUsd: this.channelLimit(record.channelId),
        spend: spend.channelFor(record.channelId),
      },
    });
    return { record, duplicate: false, warnings };
  }

  private personalLimit(userId: string): number | null {
    return resolveLimit(this.budgets.personalByUser, this.budgets.personalMonthlyUsd, userId);
  }

  private channelLimit(channelId: string): number | null {
    return resolveLimit(this.budgets.channelByChannel, this.budgets.channelMonthlyUsd, channelId);
  }

  checkRelayRequest(input: {
    userId: string;
    channelId: string;
    route: '/responses' | '/models';
    model: string | undefined;
  }): RelayUsageCheckResult {
    const personalLimit = this.personalLimit(input.userId);
    const channelLimit = this.channelLimit(input.channelId);
    if (personalLimit === null && channelLimit === null) return { allowed: true };

    if (input.route === '/responses') {
      if (typeof input.model !== 'string' || input.model.trim().length === 0) {
        return {
          allowed: false,
          status: 400,
          type: 'invalid_request_error',
          message:
            'Requests must name a model when a budget is active so its price in MODEL_PRICES can be enforced.',
        };
      }
      if (!this.prices[input.model]) {
        return {
          allowed: false,
          status: 400,
          type: 'invalid_request_error',
          message: unpricedModelMessage(input.model),
        };
      }
    }

    const period = utcMonthKey(this.clock());
    const spend = this.computeSpend(this.store.snapshot(), period);
    const personalSpend = spend.personalFor(input.userId);
    const channelSpend = spend.channelFor(input.channelId);
    if (
      (personalLimit !== null && personalSpend.unknownUnchargedRuns > 0) ||
      (channelLimit !== null && channelSpend.unknownUnchargedRuns > 0)
    ) {
      return {
        allowed: false,
        status: 402,
        type: 'insufficient_quota',
        message:
          'A prior run has unknown cost and a monthly budget is active, so further requests are blocked until the usage period resets.',
      };
    }
    if (personalLimit !== null && personalSpend.totalUsd >= personalLimit - 1e-9) {
      return {
        allowed: false,
        status: 402,
        type: 'insufficient_quota',
        message: `Monthly personal budget reached: ${formatUsd(personalSpend.totalUsd)} of ${formatUsd(personalLimit)} spent. Further requests are blocked until the budget resets on ${nextMonthLabel(period)}.`,
      };
    }
    if (channelLimit !== null && channelSpend.totalUsd >= channelLimit - 1e-9) {
      return {
        allowed: false,
        status: 402,
        type: 'insufficient_quota',
        message: `Monthly channel budget reached: ${formatUsd(channelSpend.totalUsd)} of ${formatUsd(channelLimit)} spent. Further requests are blocked until the budget resets on ${nextMonthLabel(period)}.`,
      };
    }
    return { allowed: true };
  }

  private computeSpend(records: Record<string, UsageRecord>, period: string) {
    const personal = new Map<string, SpendBreakdown>();
    const channels = new Map<string, SpendBreakdown>();
    for (const record of Object.values(records)) {
      if (utcMonthKey(record.ts) !== period) continue;
      let userSpend = personal.get(record.userId);
      if (!userSpend) {
        userSpend = emptySpend();
        personal.set(record.userId, userSpend);
      }
      addSpend(userSpend, record);
      let channelSpend = channels.get(record.channelId);
      if (!channelSpend) {
        channelSpend = emptySpend();
        channels.set(record.channelId, channelSpend);
      }
      addSpend(channelSpend, record);
    }
    return {
      personalFor: (userId: string): SpendBreakdown => personal.get(userId) ?? emptySpend(),
      channelFor: (channelId: string): SpendBreakdown => channels.get(channelId) ?? emptySpend(),
    };
  }

  private reservedFor(
    field: 'personal' | 'channel',
    id: string,
    period: string,
  ): number {
    let total = 0;
    for (const reservation of this.reservations.values()) {
      if (reservation.period !== period) continue;
      if (field === 'personal' ? reservation.userId === id : reservation.channelId === id) {
        total += reservation.amountUsd;
      }
    }
    return total;
  }

  private async claimWarning(
    args: {
      period: string;
      scope: 'personal' | 'channel';
      targetId: string;
      level: 75 | 90;
      spentUsd: number;
      limitUsd: number;
    },
    notice: BudgetWarningNotice,
  ): Promise<BudgetWarningNotice | null> {
    const key = warningKey(args.period, args.scope, args.targetId, args.level);
    let claimed = false;
    await this.warningStore.update(key, (current) => {
      if (current) return current;
      claimed = true;
      return {
        period: args.period,
        scope: args.scope,
        targetId: args.targetId,
        level: args.level,
        spentUsd: args.spentUsd,
        limitUsd: args.limitUsd,
        sentAt: this.clock(),
      };
    });
    if (!claimed) return null;
    if (this.notify) {
      try {
        await this.notify(notice);
      } catch (error) {
        await this.warningStore.delete(key).catch(() => undefined);
        throw error;
      }
    }
    return notice;
  }

  private async maybeWarn(args: {
    userId: string;
    channelId: string;
    period: string;
    personal: { limitUsd: number | null; spend: SpendBreakdown };
    channel: { limitUsd: number | null; spend: SpendBreakdown };
  }): Promise<BudgetWarningNotice[]> {
    const notices: BudgetWarningNotice[] = [];
    const scopes: Array<{
      scope: 'personal' | 'channel';
      targetId: string;
      limitUsd: number | null;
      spend: SpendBreakdown;
    }> = [
      {
        scope: 'personal',
        targetId: args.userId,
        limitUsd: args.personal.limitUsd,
        spend: args.personal.spend,
      },
      {
        scope: 'channel',
        targetId: args.channelId,
        limitUsd: args.channel.limitUsd,
        spend: args.channel.spend,
      },
    ];

    for (const item of scopes) {
      const { limitUsd } = item;
      if (limitUsd === null || limitUsd <= 0) continue;
      const ratio = item.spend.totalUsd / limitUsd;
      const level: 75 | 90 | null = ratio >= 0.9 ? 90 : ratio >= 0.75 ? 75 : null;
      if (level === null) continue;
      const percent = Math.round(ratio * 100);
      const subject =
        item.scope === 'personal' ? 'your monthly personal budget' : 'this channel\'s monthly budget';
      const notionalNote =
        item.spend.notionalUsd > 0
          ? ` Includes ${formatUsd(item.spend.notionalUsd)} notional ChatGPT plan estimate.`
          : '';
      const text = `:warning: ${level}% of ${subject} used: ${formatUsd(item.spend.totalUsd)} of ${formatUsd(limitUsd)} (${percent}%).${notionalNote}`;
      const notice: BudgetWarningNotice = {
        kind: 'budget_warning',
        level,
        scope: item.scope,
        targetId: item.targetId,
        channelId: args.channelId,
        userId: args.userId,
        period: args.period,
        spentUsd: item.spend.totalUsd,
        limitUsd,
        percent,
        text,
      };
      const claimed = await this.claimWarning(
        {
          period: args.period,
          scope: item.scope,
          targetId: item.targetId,
          level,
          spentUsd: item.spend.totalUsd,
          limitUsd,
        },
        notice,
      );
      if (claimed) notices.push(claimed);
    }
    return notices;
  }

  async reserveBudget(input: BudgetReserveInput): Promise<BudgetReserveResult> {
    validateNonEmpty(input.runId, 'runId');
    validateNonEmpty(input.userId, 'userId');
    validateNonEmpty(input.channelId, 'channelId');
    const amountUsd = input.reserveUsd ?? this.defaultReserveUsd;
    if (!Number.isFinite(amountUsd) || amountUsd < 0) {
      throw new RangeError('reserveUsd must be a finite non-negative number');
    }

    if (input.model !== undefined) {
      const personalLimit = this.personalLimit(input.userId);
      const channelLimit = this.channelLimit(input.channelId);
      if (
        (personalLimit !== null || channelLimit !== null) &&
        !this.prices[input.model]
      ) {
        return {
          allowed: false,
          reservation: null,
          blockedBy: [],
          warnings: [],
          message: unpricedModelMessage(input.model),
          reason: 'unpriced_model',
        };
      }
    }

    const existing = this.reservations.get(input.runId);
    if (existing) {
      if (existing.userId !== input.userId || existing.channelId !== input.channelId) {
        throw new Error(`Run "${input.runId}" already has a reservation for another user or channel`);
      }
      const period = existing.period;
      return {
        allowed: true,
        reservation: { ...existing },
        blockedBy: [],
        warnings: [],
        message: null,
      };
    }

    const now = this.clock();
    const period = utcMonthKey(now);
    const records = this.store.snapshot();
    const spend = this.computeSpend(records, period);
    const personalSpend = spend.personalFor(input.userId);
    const channelSpend = spend.channelFor(input.channelId);
    const personalLimit = this.personalLimit(input.userId);
    const channelLimit = this.channelLimit(input.channelId);
    if (
      (personalLimit !== null && personalSpend.unknownUnchargedRuns > 0) ||
      (channelLimit !== null && channelSpend.unknownUnchargedRuns > 0)
    ) {
      return {
        allowed: false,
        reservation: null,
        blockedBy: [],
        warnings: [],
        message:
          'A prior run has unknown cost and a monthly budget is active, so new runs are blocked until the usage period resets.',
        reason: 'unknown_usage',
      };
    }
    const personalReserved = this.reservedFor('personal', input.userId, period);
    const channelReserved = this.reservedFor('channel', input.channelId, period);

    const blockedBy: BudgetBlock[] = [];
    if (personalLimit !== null && personalSpend.totalUsd + personalReserved + amountUsd > personalLimit + 1e-9) {
      blockedBy.push({
        scope: 'personal',
        targetId: input.userId,
        period,
        limitUsd: personalLimit,
        spentUsd: personalSpend.totalUsd,
        reservedUsd: personalReserved,
        requestedUsd: amountUsd,
        message: '',
      });
    }
    if (channelLimit !== null && channelSpend.totalUsd + channelReserved + amountUsd > channelLimit + 1e-9) {
      blockedBy.push({
        scope: 'channel',
        targetId: input.channelId,
        period,
        limitUsd: channelLimit,
        spentUsd: channelSpend.totalUsd,
        reservedUsd: channelReserved,
        requestedUsd: amountUsd,
        message: '',
      });
    }
    if (blockedBy.length > 0) {
      for (const block of blockedBy) {
        block.message = formatBlocked(block);
      }
      return {
        allowed: false,
        reservation: null,
        blockedBy,
        warnings: [],
        message: truncateSlackText(blockedBy.map((block) => block.message).join('\n'), MAX_SECTION_CHARS),
        reason: 'budget',
      };
    }

    const reservation: BudgetReservation = {
      runId: input.runId,
      userId: input.userId,
      channelId: input.channelId,
      period,
      amountUsd,
    };
    // Add synchronously before any await so concurrent reserves observe it.
    this.reservations.set(reservation.runId, reservation);

    let warnings: BudgetWarningNotice[];
    try {
      warnings = await this.maybeWarn({
        userId: input.userId,
        channelId: input.channelId,
        period,
        personal: { limitUsd: personalLimit, spend: personalSpend },
        channel: { limitUsd: channelLimit, spend: channelSpend },
      });
    } catch (error) {
      this.reservations.delete(reservation.runId);
      throw error;
    }

    return {
      allowed: true,
      reservation: { ...reservation },
      blockedBy: [],
      warnings,
      message: null,
    };
  }

  releaseBudget(runId: string): boolean {
    return this.reservations.delete(runId);
  }

  getBudgetStatus(
    input: { userId: string; channelId: string },
    timestamp = this.clock(),
  ): BudgetStatus {
    const period = utcMonthKey(timestamp);
    const spend = this.computeSpend(this.store.snapshot(), period);
    const personalSpend = spend.personalFor(input.userId);
    const channelSpend = spend.channelFor(input.channelId);
    const personalLimit = this.personalLimit(input.userId);
    const channelLimit = this.channelLimit(input.channelId);
    const personalReserved = this.reservedFor('personal', input.userId, period);
    const channelReserved = this.reservedFor('channel', input.channelId, period);

    const build = (
      scope: 'personal' | 'channel',
      targetId: string,
      limitUsd: number | null,
      item: SpendBreakdown,
      reservedUsd: number,
    ): BudgetScopeStatus => {
      const used = item.totalUsd + reservedUsd;
      return {
        scope,
        targetId,
        period,
        limitUsd,
        spentUsd: item.totalUsd,
        reservedUsd,
        remainingUsd: limitUsd === null ? null : limitUsd - used,
        percentUsed: limitUsd === null || limitUsd <= 0 ? null : (used / limitUsd) * 100,
        notionalUsd: item.notionalUsd,
        unknownCostRuns: item.unknownCostRuns,
      };
    };

    return {
      period,
      generatedAt: timestamp,
      personal: build('personal', input.userId, personalLimit, personalSpend, personalReserved),
      channel: build('channel', input.channelId, channelLimit, channelSpend, channelReserved),
    };
  }

  getStats(userId: string, timestamp = this.clock()): UsageStats {
    const records = Object.values(this.store.snapshot());
    const todayStart = dayStartMs(timestamp);
    const last7Start = todayStart - 6 * DAY_MS;
    const todayEnd = todayStart + DAY_MS;

    const aggregate = (
      predicate: (record: UsageRecord) => boolean,
      userIdFilter?: string,
    ): UsageView => {
      const view = emptyView();
      for (const record of records) {
        if (!predicate(record)) continue;
        if (userIdFilter !== undefined && record.userId !== userIdFilter) continue;
        addRecordToView(view, record);
      }
      view.unknownModels.sort();
      return view;
    };

    const todayPredicate = (record: UsageRecord) =>
      record.ts >= todayStart && record.ts < todayEnd;
    const last7Predicate = (record: UsageRecord) =>
      record.ts >= last7Start && record.ts < todayEnd;

    return {
      generatedAt: timestamp,
      period: utcMonthKey(timestamp),
      today: {
        user: aggregate(todayPredicate, userId),
        overall: aggregate(todayPredicate),
      },
      last7Days: {
        user: aggregate(last7Predicate, userId),
        overall: aggregate(last7Predicate),
      },
      allTime: {
        user: aggregate(() => true, userId),
        overall: aggregate(() => true),
      },
    };
  }
}

