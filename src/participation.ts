import type { ClassifyRequest, ModelProviderAccess } from './contracts';
import type { ChannelSettings, ParticipationMode } from './channels';

export type ParticipationClassifier = (request: ClassifyRequest) => Promise<string>;

export type AuthorClassifierContext = {
  provider: ModelProviderAccess;
  codexHome: string;
  uid?: number;
  gid?: number;
  /** Releases the run/provider lease after classification. */
  release?: () => void | Promise<void>;
};

export type ResolveAuthorContext = (
  userId: string,
  context?: { channelId: string },
) => Promise<AuthorClassifierContext | undefined> | AuthorClassifierContext | undefined;

export type ParticipationLimits = {
  windowMs: number;
  maxPerUser: number;
  maxPerChannel: number;
};

export const DEFAULT_PARTICIPATION_LIMITS: Readonly<ParticipationLimits> = {
  windowMs: 60 * 60 * 1000,
  maxPerUser: 10,
  maxPerChannel: 30,
};

export type ParticipationOptions = {
  botUserId: string;
  now: () => number;
  resolveAuthorContext: ResolveAuthorContext;
  classifier: ParticipationClassifier;
  limits?: Partial<ParticipationLimits>;
  classifierTimeoutMs?: number;
  dedupeTtlMs?: number;
  maxDedupeEntries?: number;
  maxMutedThreads?: number;
  maxAnsweredThreads?: number;
  maxReplyLinks?: number;
  maxLimitKeys?: number;
};

export type SlackMessageEvent = {
  type?: string;
  subtype?: string;
  channel?: string;
  channel_type?: string;
  user?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
  bot_id?: string;
  app_id?: string;
  edited?: unknown;
};

export type RespondReason = 'dm' | 'mention' | 'thread' | 'auto';

export type IgnoreReason =
  | 'not_message'
  | 'invalid'
  | 'edit'
  | 'bot'
  | 'self'
  | 'subtype'
  | 'duplicate'
  | 'muted'
  | 'command'
  | 'not_mentioned'
  | 'not_addressed'
  | 'empty'
  | 'user_limit'
  | 'channel_limit'
  | 'classifier_declined'
  | 'classifier_error';

export type ParticipationDecision =
  | {
      respond: true;
      reason: RespondReason;
      channelId: string;
      threadTs: string;
      replyInThread: boolean;
      isDm: boolean;
      userId: string;
    }
  | { respond: false; reason: IgnoreReason };

export type DecideInput = {
  settings: Pick<ChannelSettings, 'participation'>;
  event: SlackMessageEvent;
  eventId?: string;
};

export type MuteCommand = 'mute' | 'unmute';

export type BotReplyLink = {
  channelId: string;
  replyTs: string;
  threadTs: string;
  requesterId: string;
};

export type SlackReactionAddedEvent = {
  type?: string;
  user?: string;
  reaction?: string;
  item?: {
    type?: string;
    channel?: string;
    ts?: string;
  };
};

export type ReactionHandlingResult = {
  muted: boolean;
  channelId?: string;
  threadTs?: string;
};

export type MuteCommandResult = {
  action: MuteCommand;
  channelId: string;
  threadTs: string;
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function mentionsBot(text: string | undefined, botUserId: string): boolean {
  if (!text || !botUserId) return false;
  const pattern = new RegExp(`<@${escapeRegExp(botUserId)}(?:\\|[^>]*)?>`);
  return pattern.test(text);
}

export function parseMuteCommand(
  text: string | undefined,
  botUserId?: string,
): MuteCommand | null {
  if (typeof text !== 'string') return null;
  let trimmed = text.trim();
  if (botUserId) {
    const mention = new RegExp(`^<@${escapeRegExp(botUserId)}(?:\\|[^>]*)?>\\s*`);
    trimmed = trimmed.replace(mention, '');
  }
  const lower = trimmed.toLowerCase();
  if (lower === '!mute') return 'mute';
  if (lower === '!unmute') return 'unmute';
  return null;
}

export function classifierAffirms(response: unknown): boolean {
  if (typeof response !== 'string') return false;
  const trimmed = response.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        for (const key of ['respond', 'answer', 'shouldRespond', 'should_respond']) {
          if (typeof record[key] === 'boolean') return record[key];
        }
      }
    } catch {
      // Not JSON; fall through to plain-text matching.
    }
  }
  return /^(?:yes|true|respond|answer)\b/i.test(trimmed.replace(/^["'`]+/, ''));
}

class BoundedMap<K, V> {
  private readonly entries = new Map<K, V>();

  constructor(private readonly maxEntries: number) {}

  get(key: K): V | undefined {
    return this.entries.get(key);
  }

  has(key: K): boolean {
    return this.entries.has(key);
  }

  set(key: K, value: V): void {
    if (this.maxEntries <= 0) return;
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, value);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as K | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(key: K): boolean {
    return this.entries.delete(key);
  }

  get size(): number {
    return this.entries.size;
  }
}

function threadKey(channelId: string, threadTs: string): string {
  return `${channelId}:${threadTs}`;
}

export class ParticipationController {
  readonly botUserId: string;
  private readonly now: () => number;
  private readonly resolveAuthorContext: ResolveAuthorContext;
  private readonly classifier: ParticipationClassifier;
  private readonly limits: ParticipationLimits;
  private readonly classifierTimeoutMs: number;
  private readonly dedupeTtlMs: number;
  private readonly maxLimitKeys: number;

  private readonly seen: BoundedMap<string, number>;
  private readonly mutedThreads: BoundedMap<string, number>;
  private readonly answeredThreads: BoundedMap<string, number>;
  private readonly replyLinks: BoundedMap<string, BotReplyLink>;
  private readonly userAutoWindows = new Map<string, number[]>();
  private readonly channelAutoWindows = new Map<string, number[]>();

  constructor(options: ParticipationOptions) {
    if (!options.botUserId) {
      throw new Error('botUserId is required');
    }
    this.botUserId = options.botUserId;
    this.now = options.now;
    this.resolveAuthorContext = options.resolveAuthorContext;
    this.classifier = options.classifier;
    this.limits = { ...DEFAULT_PARTICIPATION_LIMITS, ...options.limits };
    this.classifierTimeoutMs = options.classifierTimeoutMs ?? 15_000;
    this.dedupeTtlMs = options.dedupeTtlMs ?? 10 * 60 * 1000;
    this.maxLimitKeys = options.maxLimitKeys ?? 10_000;

    this.seen = new BoundedMap(options.maxDedupeEntries ?? 10_000);
    this.mutedThreads = new BoundedMap(options.maxMutedThreads ?? 10_000);
    this.answeredThreads = new BoundedMap(options.maxAnsweredThreads ?? 10_000);
    this.replyLinks = new BoundedMap(options.maxReplyLinks ?? 5000);
  }

  muteThread(channelId: string, threadTs: string): void {
    if (!channelId || !threadTs) return;
    this.mutedThreads.set(threadKey(channelId, threadTs), this.now());
  }

  unmuteThread(channelId: string, threadTs: string): boolean {
    if (!channelId || !threadTs) return false;
    return this.mutedThreads.delete(threadKey(channelId, threadTs));
  }

  isThreadMuted(channelId: string, threadTs: string): boolean {
    if (!channelId || !threadTs) return false;
    return this.mutedThreads.has(threadKey(channelId, threadTs));
  }

  markThreadAnswered(channelId: string, threadTs: string): void {
    if (!channelId || !threadTs) return;
    this.answeredThreads.set(threadKey(channelId, threadTs), this.now());
  }

  isThreadAnswered(channelId: string, threadTs: string): boolean {
    if (!channelId || !threadTs) return false;
    return this.answeredThreads.has(threadKey(channelId, threadTs));
  }

  handleMuteCommand(input: {
    channelId: string;
    threadTs?: string;
    messageTs: string;
    text?: string;
  }): MuteCommandResult | null {
    const action = parseMuteCommand(input.text, this.botUserId);
    if (!action) return null;
    const threadTs = input.threadTs || input.messageTs;
    if (!input.channelId || !threadTs) return null;
    if (action === 'mute') {
      this.muteThread(input.channelId, threadTs);
    } else {
      this.unmuteThread(input.channelId, threadTs);
    }
    return { action, channelId: input.channelId, threadTs };
  }

  recordBotReply(link: BotReplyLink): void {
    if (!link.channelId || !link.replyTs || !link.threadTs) return;
    if (link.requesterId) {
      this.replyLinks.set(threadKey(link.channelId, link.replyTs), { ...link });
    }
    this.markThreadAnswered(link.channelId, link.threadTs);
  }

  handleReactionAdded(event: SlackReactionAddedEvent): ReactionHandlingResult {
    if (event.item?.type !== undefined && event.item.type !== 'message') {
      return { muted: false };
    }
    const reaction = event.reaction?.toLowerCase();
    if (reaction !== '-1' && reaction !== 'thumbsdown') {
      return { muted: false };
    }
    const reactor = event.user;
    const channelId = event.item?.channel;
    const replyTs = event.item?.ts;
    if (!reactor || !channelId || !replyTs || reactor === this.botUserId) {
      return { muted: false };
    }
    const link = this.replyLinks.get(threadKey(channelId, replyTs));
    if (!link || link.requesterId !== reactor) {
      return { muted: false };
    }
    this.muteThread(link.channelId, link.threadTs);
    return { muted: true, channelId: link.channelId, threadTs: link.threadTs };
  }

  private isDuplicate(
    channelId: string,
    ts: string,
    eventId: string | undefined,
    now: number,
  ): boolean {
    const keys = [`m:${channelId}:${ts}`];
    if (eventId) keys.push(`e:${eventId}`);
    let duplicate = false;
    for (const key of keys) {
      const seenAt = this.seen.get(key);
      if (seenAt === undefined) continue;
      if (now - seenAt < this.dedupeTtlMs) {
        duplicate = true;
      } else {
        this.seen.delete(key);
      }
    }
    if (duplicate) return true;
    for (const key of keys) this.seen.set(key, now);
    return false;
  }

  private pruneWindow(
    map: Map<string, number[]>,
    key: string,
    now: number,
    windowMs: number,
  ): number[] {
    const existing = map.get(key) ?? [];
    const cutoff = now - windowMs;
    const fresh = existing.filter((timestamp) => timestamp > cutoff);
    map.delete(key);
    if (fresh.length > 0) map.set(key, fresh);
    return fresh;
  }

  private appendWindow(
    map: Map<string, number[]>,
    key: string,
    times: number[],
    now: number,
  ): void {
    if (this.maxLimitKeys <= 0) return;
    map.delete(key);
    map.set(key, [...times, now]);
    while (map.size > this.maxLimitKeys) {
      const oldest = map.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  private reserveAutoLimit(
    userId: string,
    channelId: string,
  ): 'ok' | 'user_limit' | 'channel_limit' {
    const now = this.now();
    const { windowMs, maxPerUser, maxPerChannel } = this.limits;
    const userTimes = this.pruneWindow(this.userAutoWindows, userId, now, windowMs);
    const channelTimes = this.pruneWindow(this.channelAutoWindows, channelId, now, windowMs);
    if (userTimes.length >= maxPerUser) return 'user_limit';
    if (channelTimes.length >= maxPerChannel) return 'channel_limit';
    this.appendWindow(this.userAutoWindows, userId, userTimes, now);
    this.appendWindow(this.channelAutoWindows, channelId, channelTimes, now);
    return 'ok';
  }

  private async runClassifier(request: ClassifyRequest): Promise<string> {
    if (this.classifierTimeoutMs <= 0) {
      return Promise.resolve().then(() => this.classifier(request));
    }
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    const timer = setTimeout(
      () => reject(new Error('classifier timed out')),
      this.classifierTimeoutMs,
    );
    Promise.resolve()
      .then(() => this.classifier(request))
      .then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    return promise;
  }

  private respond(
    reason: RespondReason,
    channelId: string,
    threadRoot: string,
    userId: string,
    isDm: boolean,
    threadReply: boolean,
  ): ParticipationDecision {
    this.markThreadAnswered(channelId, threadRoot);
    return {
      respond: true,
      reason,
      channelId,
      threadTs: threadRoot,
      replyInThread: isDm ? threadReply : true,
      isDm,
      userId,
    };
  }

  async decide(input: DecideInput): Promise<ParticipationDecision> {
    const { event, settings } = input;
    if (event.type !== undefined && event.type !== 'message') {
      return { respond: false, reason: 'not_message' };
    }
    const channelId = event.channel;
    const ts = event.ts;
    if (typeof channelId !== 'string' || !channelId || typeof ts !== 'string' || !ts) {
      return { respond: false, reason: 'invalid' };
    }
    if (
      event.subtype === 'message_changed' ||
      event.subtype === 'message_deleted' ||
      event.edited !== undefined
    ) {
      return { respond: false, reason: 'edit' };
    }
    if (
      event.bot_id !== undefined ||
      event.app_id !== undefined ||
      event.subtype === 'bot_message'
    ) {
      return { respond: false, reason: 'bot' };
    }
    if (event.subtype !== undefined && event.subtype !== 'thread_broadcast' && event.subtype !== 'file_share') {
      return { respond: false, reason: 'subtype' };
    }
    const userId = event.user;
    if (typeof userId !== 'string' || !userId) {
      return { respond: false, reason: 'invalid' };
    }
    if (userId === this.botUserId) {
      return { respond: false, reason: 'self' };
    }

    const now = this.now();
    if (this.isDuplicate(channelId, ts, input.eventId, now)) {
      return { respond: false, reason: 'duplicate' };
    }

    const eventThreadTs =
      typeof event.thread_ts === 'string' && event.thread_ts !== '' ? event.thread_ts : undefined;
    const threadRoot = eventThreadTs ?? ts;
    if (this.isThreadMuted(channelId, threadRoot)) {
      return { respond: false, reason: 'muted' };
    }

    const text = typeof event.text === 'string' ? event.text : '';
    if (parseMuteCommand(text, this.botUserId)) {
      return { respond: false, reason: 'command' };
    }

    const isDm = event.channel_type === 'im' || channelId.startsWith('D');
    const mentioned = mentionsBot(text, this.botUserId);
    const threadReply = eventThreadTs !== undefined && eventThreadTs !== ts;
    const mode: ParticipationMode = settings.participation;

    if (isDm) {
      return this.respond('dm', channelId, threadRoot, userId, true, threadReply);
    }
    if (mentioned) {
      return this.respond('mention', channelId, threadRoot, userId, false, threadReply);
    }
    if (threadReply) {
      if (
        (mode === 'thread' || mode === 'auto') &&
        this.isThreadAnswered(channelId, threadRoot)
      ) {
        return this.respond('thread', channelId, threadRoot, userId, false, true);
      }
      return {
        respond: false,
        reason: mode === 'mention' ? 'not_mentioned' : 'not_addressed',
      };
    }

    if (mode !== 'auto') {
      return { respond: false, reason: 'not_mentioned' };
    }
    const trimmed = text.trim();
    if (!trimmed) {
      return { respond: false, reason: 'empty' };
    }

    const reserved = this.reserveAutoLimit(userId, channelId);
    if (reserved === 'user_limit' || reserved === 'channel_limit') {
      return { respond: false, reason: reserved };
    }

    try {
      const context = await this.resolveAuthorContext(userId, { channelId });
      if (!context || !context.provider) {
        if (context) {
          try {
            await context.release?.();
          } catch {
            // Provider release is best-effort and must not change the decision.
          }
        }
        return { respond: false, reason: 'classifier_error' };
      }
      try {
        const response = await this.runClassifier({
          text: trimmed,
          provider: context.provider,
          codexHome: context.codexHome,
          ...(context.uid === undefined ? {} : { uid: context.uid }),
          ...(context.gid === undefined ? {} : { gid: context.gid }),
        });
        if (!classifierAffirms(response)) {
          return { respond: false, reason: 'classifier_declined' };
        }
        return this.respond('auto', channelId, threadRoot, userId, false, false);
      } finally {
        try {
          await context.release?.();
        } catch {
          // Provider release is best-effort and must not change the decision.
        }
      }
    } catch {
      return { respond: false, reason: 'classifier_error' };
    }
  }
}

export function createParticipationController(
  options: ParticipationOptions,
): ParticipationController {
  return new ParticipationController(options);
}
