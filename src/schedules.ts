import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { EncryptionKey } from './crypto';
import type { ApprovalRequest, ToolContext, ToolDef, ToolResult } from './contracts';
import { SealedJsonStore } from './store';

export const MIN_INTERVAL_MINUTES = 15;
export const MAX_LATE_MS = 60 * 60 * 1000;
export const DEFAULT_MAX_SCHEDULES_PER_USER = 10;
const MAX_INTERVAL_MINUTES = 525_600;
const MAX_PROMPT_LENGTH = 4000;

const DestinationSchema = z.object({
  channelId: z.string().min(1),
  threadTs: z.string().nullable(),
  isDm: z.boolean(),
});

export type ScheduleDestination = z.infer<typeof DestinationSchema>;

function baseShape() {
  return {
    id: z.string().min(1),
    teamId: z.string().min(1),
    userId: z.string().min(1),
    prompt: z.string().min(1).max(MAX_PROMPT_LENGTH),
    timeZone: z.string().min(1).max(100),
    destination: DestinationSchema,
    createdAt: z.number(),
    nextRunAt: z.number().nullable(),
    lastRunAt: z.number().nullable(),
  };
}

const ScheduleSchema = z.discriminatedUnion('kind', [
  z.object({
    ...baseShape(),
    kind: z.literal('once'),
    runAt: z.number(),
  }),
  z.object({
    ...baseShape(),
    kind: z.literal('daily'),
    hour: z.number().int().min(0).max(23),
    minute: z.number().int().min(0).max(59),
  }),
  z.object({
    ...baseShape(),
    kind: z.literal('weekly'),
    hour: z.number().int().min(0).max(23),
    minute: z.number().int().min(0).max(59),
    daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  }),
  z.object({
    ...baseShape(),
    kind: z.literal('interval'),
    intervalMinutes: z.number().int().min(MIN_INTERVAL_MINUTES).max(MAX_INTERVAL_MINUTES),
  }),
]);

export type Schedule = z.infer<typeof ScheduleSchema>;
export type ScheduleKind = Schedule['kind'];

export type ScheduledJob = {
  schedule: Schedule;
  /** The due time that was claimed (may be before claimedAt). */
  scheduledFor: number;
  claimedAt: number;
};

export type RequestApproval = (
  request: ApprovalRequest,
  ctx: ToolContext,
) => Promise<boolean>;

export type ScheduleServiceDeps = {
  filePath: string;
  keys: readonly EncryptionKey[];
  now: () => number;
  requestApproval: RequestApproval;
  newId?: () => string;
  storeName?: string;
  maxSchedulesPerUser?: number;
};

const CreateScheduleInput = z.object({
  kind: z.enum(['once', 'daily', 'weekly', 'interval']),
  prompt: z.string().min(1).max(MAX_PROMPT_LENGTH),
  timezone: z.string().min(1).max(100),
  runAt: z.string().optional(),
  time: z.string().optional(),
  daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
  intervalMinutes: z
    .number()
    .int()
    .min(MIN_INTERVAL_MINUTES)
    .max(MAX_INTERVAL_MINUTES)
    .optional(),
});

const ListSchedulesInput = z.object({});

const CancelScheduleInput = z.object({
  id: z.string().min(1).max(200),
});

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ONCE_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/;

type LocalParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

function errorResult(text: string): ToolResult {
  return { text, isError: true };
}

class InputError extends Error {}

class ScheduleLimitError extends Error {}

function isValidTimeZone(timeZone: string): boolean {
  if (timeZone.length === 0 || timeZone.length > 100) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(0);
    return true;
  } catch {
    return false;
  }
}

function localParts(instant: number, timeZone: string): LocalParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const values: Record<string, string> = {};
  for (const part of formatter.formatToParts(new Date(instant))) {
    if (part.type !== 'literal') values[part.type] = part.value;
  }
  const read = (type: string): number => Number(values[type]);
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: read('hour'),
    minute: read('minute'),
    second: read('second'),
  };
}

function zoneOffsetMs(instant: number, timeZone: string): number {
  const p = localParts(instant, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/**
 * Resolve a local wall-clock time in an IANA zone to a UTC instant.
 *
 * - Ambiguous times (DST fall-back overlap) resolve to the earlier instant, so
 *   a schedule runs once on that local day.
 * - Nonexistent times (DST spring-forward gap) shift forward by the gap size
 *   (e.g. 02:30 becomes 03:30 local on a 02:00->03:00 transition).
 */
function localToInstant(
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): number {
  const wallMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const HOUR = 3_600_000;
  const offsets = new Set<number>();
  for (const hours of [-36, -24, -12, 0, 12, 24, 36]) {
    offsets.add(zoneOffsetMs(wallMs + hours * HOUR, timeZone));
  }

  const exact: number[] = [];
  const candidates: { instant: number; diff: number }[] = [];
  for (const offset of offsets) {
    const instant = wallMs - offset;
    const p = localParts(instant, timeZone);
    const localAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const diff = localAsUtc - wallMs;
    if (diff === 0) exact.push(instant);
    candidates.push({ instant, diff });
  }
  if (exact.length > 0) return Math.min(...exact);

  const forward = candidates
    .filter((candidate) => candidate.diff > 0)
    .sort((a, b) => a.diff - b.diff);
  const firstForward = forward[0];
  if (firstForward) return firstForward.instant;

  candidates.sort((a, b) => Math.abs(a.diff) - Math.abs(b.diff));
  const fallback = candidates[0];
  if (!fallback) throw new Error('Could not resolve local time');
  return fallback.instant;
}

function parseTimeOfDay(value: string | undefined): { hour: number; minute: number } | null {
  if (!value) return null;
  const match = TIME_RE.exec(value);
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

function parseOnceInstant(value: string | undefined): number | null {
  if (!value) return null;
  const match = ONCE_RE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? '0');
  const millisecond = match[7] ? Number(match[7].padEnd(3, '0')) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millisecond));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null;
  }

  const zone = match[8];
  if (!zone) return null;
  let offsetMinutes = 0;
  if (zone !== 'Z') {
    const sign = zone[0] === '+' ? 1 : -1;
    const offsetHours = Number(zone.slice(1, 3));
    const offsetMins = Number(zone.slice(4, 6));
    if (offsetHours > 23 || offsetMins > 59) return null;
    offsetMinutes = sign * (offsetHours * 60 + offsetMins);
  }
  const instant =
    Date.UTC(year, month - 1, day, hour, minute, second, millisecond) -
    offsetMinutes * 60_000;
  return Number.isFinite(instant) ? instant : null;
}

/** Smallest occurrence of a recurring schedule strictly after `afterMs`. */
function nextOccurrence(schedule: Schedule, afterMs: number): number | null {
  switch (schedule.kind) {
    case 'once':
      return null;
    case 'interval': {
      const intervalMs = schedule.intervalMinutes * 60_000;
      const anchor = schedule.nextRunAt ?? afterMs;
      const steps = Math.floor((afterMs - anchor) / intervalMs) + 1;
      return anchor + steps * intervalMs;
    }
    case 'daily':
    case 'weekly': {
      const start = localParts(afterMs, schedule.timeZone);
      const maxDays = schedule.kind === 'weekly' ? 371 : 8;
      for (let i = 0; i < maxDays; i++) {
        const date = new Date(Date.UTC(start.year, start.month - 1, start.day + i));
        if (
          schedule.kind === 'weekly' &&
          !schedule.daysOfWeek.includes(date.getUTCDay())
        ) {
          continue;
        }
        const instant = localToInstant(
          schedule.timeZone,
          date.getUTCFullYear(),
          date.getUTCMonth() + 1,
          date.getUTCDate(),
          schedule.hour,
          schedule.minute,
        );
        if (instant > afterMs) return instant;
      }
      throw new Error(`Could not compute next run for schedule ${schedule.id}`);
    }
  }
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatZoned(instant: number, timeZone: string): string {
  const p = localParts(instant, timeZone);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}`;
}

function describeSchedule(schedule: Schedule): string {
  switch (schedule.kind) {
    case 'once':
      return `once at ${formatZoned(schedule.runAt, schedule.timeZone)}`;
    case 'daily':
      return `daily at ${pad2(schedule.hour)}:${pad2(schedule.minute)}`;
    case 'weekly': {
      const days = schedule.daysOfWeek
        .map((day) => DAY_NAMES[day] ?? String(day))
        .join(', ');
      return `weekly on ${days} at ${pad2(schedule.hour)}:${pad2(schedule.minute)}`;
    }
    case 'interval':
      return `every ${schedule.intervalMinutes} minute${schedule.intervalMinutes === 1 ? '' : 's'}`;
  }
}

function describeDestination(destination: ScheduleDestination): string {
  const where = destination.isDm
    ? `DM ${destination.channelId}`
    : `channel ${destination.channelId}`;
  return destination.threadTs
    ? `${where} thread ${destination.threadTs}`
    : `${where} (top level)`;
}

/**
 * Encrypted schedules plus the create/list/cancel tools. Claiming due runs is
 * atomic and persisted before the job is executed, so a restart never runs a
 * claimed job twice.
 */
export class ScheduleService {
  private readonly store: SealedJsonStore<Schedule>;
  private readonly clock: () => number;
  private readonly requestApproval: RequestApproval;
  private readonly newId: () => string;
  private readonly maxPerUser: number;

  constructor(deps: ScheduleServiceDeps) {
    this.store = new SealedJsonStore({
      name: deps.storeName ?? 'schedules',
      filePath: deps.filePath,
      schema: ScheduleSchema,
      keys: deps.keys,
    });
    this.clock = deps.now;
    this.requestApproval = deps.requestApproval;
    this.newId = deps.newId ?? (() => randomUUID());
    const limit = deps.maxSchedulesPerUser ?? DEFAULT_MAX_SCHEDULES_PER_USER;
    this.maxPerUser = Math.max(1, Math.floor(limit));
  }

  now(): number {
    return this.clock();
  }

  tools(): ToolDef[] {
    return [
      {
        name: 'create_schedule',
        description:
          'Schedule a future prompt in this conversation. kind is "once" (runAt ISO 8601 with an explicit offset or Z), "daily" or "weekly" (time "HH:MM" in the IANA timezone; weekly also needs daysOfWeek with 0=Sunday), or "interval" (intervalMinutes >= 15). Not allowed from scheduled runs.',
        input: CreateScheduleInput,
        readOnly: false,
        run: (input, ctx) => this.createSchedule(input, ctx),
      },
      {
        name: 'list_schedules',
        description: 'List your scheduled runs with their next run time, time zone, destination and prompt.',
        input: ListSchedulesInput,
        readOnly: true,
        run: (input, ctx) => this.listSchedules(input, ctx),
      },
      {
        name: 'cancel_schedule',
        description: 'Cancel one of your scheduled runs by id.',
        input: CancelScheduleInput,
        readOnly: false,
        run: (input, ctx) => this.cancelSchedule(input, ctx),
      },
    ];
  }

  /** All schedules owned by a user in a team (never another user's). */
  listForUser(teamId: string, userId: string): Schedule[] {
    return Object.values(this.store.snapshot())
      .filter((schedule) => schedule.teamId === teamId && schedule.userId === userId)
      .sort(
        (a, b) =>
          (a.nextRunAt ?? Number.POSITIVE_INFINITY) -
            (b.nextRunAt ?? Number.POSITIVE_INFINITY) || a.id.localeCompare(b.id),
      );
  }

  private async approved(request: ApprovalRequest, ctx: ToolContext): Promise<boolean> {
    try {
      return (await this.requestApproval(request, ctx)) === true;
    } catch {
      return false;
    }
  }

  private buildSchedule(
    data: z.infer<typeof CreateScheduleInput>,
    ctx: ToolContext,
    now: number,
  ): Schedule {
    const prompt = data.prompt.trim();
    if (prompt.length === 0) throw new InputError('Prompt cannot be empty.');
    if (prompt.length > MAX_PROMPT_LENGTH) {
      throw new InputError(`Prompt must be at most ${MAX_PROMPT_LENGTH} characters.`);
    }
    if (!isValidTimeZone(data.timezone)) {
      throw new InputError('Invalid IANA time zone.');
    }
    const base = {
      id: this.newId(),
      teamId: ctx.teamId,
      userId: ctx.userId,
      prompt,
      timeZone: data.timezone,
      destination: {
        channelId: ctx.channelId,
        threadTs: ctx.threadTs === '' ? null : ctx.threadTs,
        isDm: ctx.isDm,
      } satisfies ScheduleDestination,
      createdAt: now,
      lastRunAt: null,
    };

    switch (data.kind) {
      case 'once': {
        const runAt = parseOnceInstant(data.runAt);
        if (runAt === null) {
          throw new InputError('runAt must be an ISO 8601 timestamp with an explicit offset or Z.');
        }
        if (runAt <= now) throw new InputError('runAt must be in the future.');
        return { ...base, kind: 'once', runAt, nextRunAt: runAt };
      }
      case 'daily': {
        const time = parseTimeOfDay(data.time);
        if (!time) throw new InputError('time must be HH:MM in 24-hour format.');
        const provisional: Schedule = {
          ...base,
          kind: 'daily',
          hour: time.hour,
          minute: time.minute,
          nextRunAt: null,
        };
        const next = nextOccurrence(provisional, now);
        if (next === null) throw new InputError('Could not compute next run.');
        return { ...provisional, nextRunAt: next };
      }
      case 'weekly': {
        const time = parseTimeOfDay(data.time);
        if (!time) throw new InputError('time must be HH:MM in 24-hour format.');
        if (!data.daysOfWeek || data.daysOfWeek.length === 0) {
          throw new InputError('daysOfWeek is required for weekly schedules (0=Sunday).');
        }
        const daysOfWeek = [...new Set(data.daysOfWeek)].sort((a, b) => a - b);
        const provisional: Schedule = {
          ...base,
          kind: 'weekly',
          hour: time.hour,
          minute: time.minute,
          daysOfWeek,
          nextRunAt: null,
        };
        const next = nextOccurrence(provisional, now);
        if (next === null) throw new InputError('Could not compute next run.');
        return { ...provisional, nextRunAt: next };
      }
      case 'interval': {
        if (data.intervalMinutes === undefined) {
          throw new InputError(
            `intervalMinutes is required for interval schedules (at least ${MIN_INTERVAL_MINUTES}).`,
          );
        }
        if (data.intervalMinutes < MIN_INTERVAL_MINUTES) {
          throw new InputError(`intervalMinutes must be at least ${MIN_INTERVAL_MINUTES}.`);
        }
        return {
          ...base,
          kind: 'interval',
          intervalMinutes: data.intervalMinutes,
          nextRunAt: now + data.intervalMinutes * 60_000,
        };
      }
    }
  }

  private async createSchedule(
    input: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    if (ctx.scheduled) {
      return errorResult('Schedules cannot be created from a scheduled run.');
    }
    const parsed = CreateScheduleInput.safeParse(input);
    if (!parsed.success) {
      return errorResult(
        'Invalid schedule: provide kind (once, daily, weekly, interval), prompt, timezone and the fields for that kind.',
      );
    }
    const now = this.clock();
    let schedule: Schedule;
    try {
      schedule = this.buildSchedule(parsed.data, ctx, now);
    } catch (error) {
      if (error instanceof InputError) return errorResult(error.message);
      throw error;
    }

    if (this.listForUser(ctx.teamId, ctx.userId).length >= this.maxPerUser) {
      return errorResult(`You can have at most ${this.maxPerUser} schedules.`);
    }

    const ok = await this.approved(
      {
        title: 'Create schedule',
        tool: 'create_schedule',
        args: {
          schedule: describeSchedule(schedule),
          timezone: schedule.timeZone,
          prompt: schedule.prompt,
          destination: schedule.destination,
          nextRunAt: new Date(schedule.nextRunAt ?? now).toISOString(),
        },
        readOnlyHint: false,
      },
      ctx,
    );
    if (!ok) return errorResult('Schedule creation was not approved.');

    try {
      await this.store.mutate((draft) => {
        let count = 0;
        for (const existing of Object.values(draft)) {
          if (existing.teamId === ctx.teamId && existing.userId === ctx.userId) count++;
        }
        if (count >= this.maxPerUser) throw new ScheduleLimitError();
        if (draft[schedule.id]) throw new Error('duplicate schedule id');
        draft[schedule.id] = schedule;
      });
    } catch (error) {
      if (error instanceof ScheduleLimitError) {
        return errorResult(`You can have at most ${this.maxPerUser} schedules.`);
      }
      if (error instanceof Error && error.message === 'duplicate schedule id') {
        return errorResult('Could not allocate a schedule id; try again.');
      }
      throw error;
    }
    return {
      text: `Created schedule ${schedule.id}: ${describeSchedule(schedule)} (${schedule.timeZone}).`,
    };
  }

  private async listSchedules(
    input: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const parsed = ListSchedulesInput.safeParse(input);
    if (!parsed.success) return errorResult('Invalid list options.');
    const schedules = this.listForUser(ctx.teamId, ctx.userId);
    if (schedules.length === 0) return { text: 'No schedules.' };
    const lines = ['Schedules:'];
    for (const schedule of schedules) {
      const next =
        schedule.nextRunAt === null
          ? 'none'
          : `${new Date(schedule.nextRunAt).toISOString()} (${formatZoned(schedule.nextRunAt, schedule.timeZone)})`;
      lines.push(
        `- id ${schedule.id}: ${describeSchedule(schedule)} [${schedule.timeZone}]; next run ${next}; destination ${describeDestination(schedule.destination)}; prompt ${JSON.stringify(schedule.prompt)}`,
      );
    }
    return { text: lines.join('\n') };
  }

  private async cancelSchedule(
    input: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const parsed = CancelScheduleInput.safeParse(input);
    if (!parsed.success) return errorResult('Invalid schedule id.');
    const id = parsed.data.id.trim();
    if (id.length === 0) return errorResult('Invalid schedule id.');
    const existing = this.store.get(id);
    if (!existing || existing.teamId !== ctx.teamId || existing.userId !== ctx.userId) {
      return errorResult('Schedule not found.');
    }
    const deleted = await this.store.delete(id);
    if (!deleted) return errorResult('Schedule not found.');
    return { text: `Canceled schedule ${id}.` };
  }

  /**
   * Atomically claim all due schedules that are not in `skipIds`.
   *
   * The claim is persisted (nextRunAt advanced, or a one-time schedule deleted)
   * before any job is returned. Runs more than one hour late are skipped and
   * only their schedule is advanced. A crash or restart after this call will
   * therefore never execute the same occurrence twice.
   */
  async claimDue(skipIds: ReadonlySet<string> = new Set()): Promise<ScheduledJob[]> {
    const now = this.clock();
    const snapshot = this.store.snapshot();
    const candidates = Object.keys(snapshot).filter((id) => {
      const schedule = snapshot[id];
      if (!schedule) return false;
      if (skipIds.has(id)) return false;
      return schedule.nextRunAt !== null && schedule.nextRunAt <= now;
    });
    if (candidates.length === 0) return [];

    const jobs: ScheduledJob[] = [];
    await this.store.mutate((draft) => {
      for (const id of candidates) {
        const current = draft[id];
        if (!current) continue;
        if (skipIds.has(id)) continue;
        if (current.nextRunAt === null || current.nextRunAt > now) continue;
        const scheduledFor = current.nextRunAt;
        const late = now - scheduledFor > MAX_LATE_MS;

        if (late) {
          if (current.kind === 'once') {
            delete draft[id];
          } else {
            const next = nextOccurrence(current, now);
            draft[id] = { ...current, nextRunAt: next } as Schedule;
          }
          continue;
        }

        if (current.kind === 'once') {
          delete draft[id];
          const claimed: Schedule = { ...current, nextRunAt: null };
          jobs.push({ schedule: claimed, scheduledFor, claimedAt: now });
        } else {
          const next = nextOccurrence(current, now);
          const updated: Schedule = { ...current, nextRunAt: next, lastRunAt: now };
          draft[id] = updated;
          jobs.push({ schedule: updated, scheduledFor, claimedAt: now });
        }
      }
    });
    return jobs;
  }
}

export function createScheduleService(deps: ScheduleServiceDeps): ScheduleService {
  return new ScheduleService(deps);
}

export type ScheduleRunner = (
  job: ScheduledJob,
  signal: AbortSignal,
) => Promise<void> | void;

export type SchedulerDeps = {
  service: ScheduleService;
  run: ScheduleRunner;
  pollIntervalMs?: number;
  onError?: (error: unknown, job?: ScheduledJob) => void;
};

/** Build the ToolContext for a claimed scheduled job. */
export function scheduledRunContext(
  job: ScheduledJob,
  runId: string,
  signal: AbortSignal,
): ToolContext {
  const { schedule } = job;
  return {
    runId,
    userId: schedule.userId,
    teamId: schedule.teamId,
    channelId: schedule.destination.channelId,
    threadTs: schedule.destination.threadTs ?? '',
    messageTs: '',
    isDm: schedule.destination.isDm,
    scheduled: true,
    signal,
  };
}

/**
 * Polls for due schedules. Claims happen durably in {@link ScheduleService}
 * before a runner starts; at most one run per schedule is active at a time.
 */
export class Scheduler {
  private readonly service: ScheduleService;
  private readonly run: ScheduleRunner;
  private readonly pollIntervalMs: number;
  private readonly onError: (error: unknown, job?: ScheduledJob) => void;
  private readonly running = new Map<string, AbortController>();
  private readonly ticks = new Set<Promise<void>>();
  private readonly idleWaiters: (() => void)[] = [];
  private activeCount = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private wakeSleep: (() => void) | null = null;
  private loopPromise: Promise<void> | null = null;
  private closed = false;

  constructor(deps: SchedulerDeps) {
    this.service = deps.service;
    this.run = deps.run;
    this.pollIntervalMs = Math.max(1, Math.floor(deps.pollIntervalMs ?? 15_000));
    this.onError =
      deps.onError ??
      ((error) => {
        console.error('[schedules] scheduled run failed:', error);
      });
  }

  isRunning(scheduleId: string): boolean {
    return this.running.has(scheduleId);
  }

  start(): void {
    if (this.closed || this.loopPromise) return;
    this.loopPromise = this.loop();
  }

  private async loop(): Promise<void> {
    while (!this.closed) {
      try {
        await this.tick();
      } catch (error) {
        this.reportError(error);
      }
      if (this.closed) break;
      await this.sleep(this.pollIntervalMs);
    }
  }

  private sleep(ms: number): Promise<void> {
    if (this.closed) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    const finish = (): void => {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      this.wakeSleep = null;
      resolve();
    };
    this.wakeSleep = finish;
    this.timer = setTimeout(finish, ms);
    return promise;
  }

  tick(): Promise<void> {
    const promise = this.runTick();
    this.ticks.add(promise);
    const cleanup = (): void => {
      this.ticks.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  private async runTick(): Promise<void> {
    if (this.closed) return;
    const skip = new Set(this.running.keys());
    const jobs = await this.service.claimDue(skip);
    if (this.closed) return;
    for (const job of jobs) {
      if (this.closed) break;
      if (this.running.has(job.schedule.id)) continue;
      this.launch(job);
    }
  }

  private launch(job: ScheduledJob): void {
    const id = job.schedule.id;
    const controller = new AbortController();
    this.running.set(id, controller);
    this.activeCount++;
    let result: Promise<void>;
    try {
      result = Promise.resolve(this.run(job, controller.signal));
    } catch (error) {
      result = Promise.reject(error);
    }
    void result.then(
      () => {
        this.finishRun(id);
      },
      (error) => {
        if (!controller.signal.aborted) this.reportError(error, job);
        this.finishRun(id);
      },
    );
  }

  private finishRun(id: string): void {
    this.running.delete(id);
    this.activeCount--;
    if (this.activeCount === 0) {
      for (const wake of this.idleWaiters.splice(0)) wake();
    }
  }

  private reportError(error: unknown, job?: ScheduledJob): void {
    try {
      this.onError(error, job);
    } catch {
      // Error reporting must not break the scheduler loop.
    }
  }

  async waitForIdle(): Promise<void> {
    while (this.activeCount > 0) {
      const { promise, resolve } = Promise.withResolvers<void>();
      this.idleWaiters.push(resolve);
      await promise;
    }
  }

  /** Stop polling, abort in-flight runs and wait for them to settle. */
  async stop(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.wakeSleep?.();
    }
    while (this.ticks.size > 0) {
      await Promise.allSettled([...this.ticks]);
    }
    for (const controller of this.running.values()) controller.abort();
    await this.waitForIdle();
    if (this.loopPromise) {
      await this.loopPromise;
      this.loopPromise = null;
    }
  }
}

export function createScheduler(deps: SchedulerDeps): Scheduler {
  return new Scheduler(deps);
}
