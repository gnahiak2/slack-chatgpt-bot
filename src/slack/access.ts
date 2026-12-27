import type { ToolContext } from '../contracts';

export type SlackUserProfile = {
  display_name?: string;
  title?: string;
  tz?: string;
  real_name?: string;
  email?: string;
};

export type SlackUserRecord = {
  id?: string;
  team_id?: string;
  deleted?: boolean;
  is_bot?: boolean;
  is_app_user?: boolean;
  is_restricted?: boolean;
  is_ultra_restricted?: boolean;
  is_guest?: boolean;
  is_ext_shared?: boolean;
  profile?: SlackUserProfile;
};

export type SlackChannelRecord = {
  id?: string;
  name?: string;
  is_channel?: boolean;
  is_group?: boolean;
  is_private?: boolean;
  is_im?: boolean;
  is_mpim?: boolean;
  is_archived?: boolean;
  is_member?: boolean;
  user?: string;
};

export type SlackMessageRecord = {
  ts?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  subtype?: string;
  thread_ts?: string;
  reply_count?: number;
};

export type SlackApiResponse<T extends object = object> = {
  ok?: boolean;
  error?: string;
  response_metadata?: { next_cursor?: string };
} & T;

export type SlackMethod<A, T extends object> = (args: A) => Promise<SlackApiResponse<T>>;

export type SlackUploadFileArgs = {
  channel_id: string;
  file: Buffer;
  filename: string;
  title?: string;
  initial_comment?: string;
} & ({ thread_ts: string } | { thread_ts?: never });

export type SlackApi = {
  users: {
    info: SlackMethod<{ user: string }, { user?: SlackUserRecord }>;
  };
  conversations: {
    info: SlackMethod<{ channel: string }, { channel?: SlackChannelRecord }>;
    list: SlackMethod<
      {
        limit?: number;
        cursor?: string;
        types?: string;
        exclude_archived?: boolean;
      },
      { channels?: SlackChannelRecord[] }
    >;
    history: SlackMethod<
      {
        channel: string;
        limit?: number;
        cursor?: string;
        oldest?: string;
        latest?: string;
        inclusive?: boolean;
      },
      { messages?: SlackMessageRecord[] }
    >;
    replies: SlackMethod<
      {
        channel: string;
        ts: string;
        limit?: number;
        cursor?: string;
        oldest?: string;
        latest?: string;
        inclusive?: boolean;
      },
      { messages?: SlackMessageRecord[] }
    >;
  };
  chat: {
    postMessage: SlackMethod<
      {
        channel: string;
        text: string;
        thread_ts?: string;
        mrkdwn?: boolean;
        unfurl_links?: boolean;
        unfurl_media?: boolean;
      },
      { ts?: string; channel?: string }
    >;
  };
  reactions: {
    add: SlackMethod<{ channel: string; timestamp: string; name: string }, object>;
  };
  files: {
    uploadV2: SlackMethod<SlackUploadFileArgs, object>;
  };
};

export class SlackCallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SlackCallError';
  }
}

export type SlackRetryOptions = {
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  maxRetryDelayMs?: number;
};

type UnknownObject = { [key: string]: unknown };

function asObject(value: unknown): UnknownObject | undefined {
  return typeof value === 'object' && value !== null ? (value as UnknownObject) : undefined;
}

function extractRateLimitMs(error: unknown, response: unknown): number | null {
  let status: number | undefined;
  let code: string | undefined;
  let retryAfter: unknown;
  let dataError: string | undefined;

  for (const candidate of [asObject(error), asObject(response)]) {
    if (!candidate) continue;
    if (status === undefined && typeof candidate.status === 'number') {
      status = candidate.status;
    }
    if (code === undefined && typeof candidate.code === 'string') {
      code = candidate.code;
    }
    if (retryAfter === undefined) {
      if (candidate.retryAfter !== undefined) retryAfter = candidate.retryAfter;
      else if (candidate.retry_after !== undefined) retryAfter = candidate.retry_after;
    }
    const data = asObject(candidate.data);
    if (data) {
      if (candidate.error === 'ratelimited' || data.error === 'ratelimited') {
        status = 429;
      }
      if (retryAfter === undefined && data.retry_after !== undefined) {
        retryAfter = data.retry_after;
      }
      if (dataError === undefined && typeof data.error === 'string') {
        dataError = data.error;
      }
    }
    if (candidate.error === 'ratelimited') status = 429;
  }

  const rateLimited =
    status === 429 ||
    code === 'slack_webapi_rate_limited_error' ||
    dataError === 'ratelimited' ||
    (retryAfter !== undefined &&
      (typeof retryAfter === 'number' || typeof retryAfter === 'string'));
  if (!rateLimited) return null;

  let seconds = 1;
  if (typeof retryAfter === 'number' && Number.isFinite(retryAfter)) {
    seconds = retryAfter;
  } else if (typeof retryAfter === 'string') {
    const parsed = Number(retryAfter);
    if (Number.isFinite(parsed)) seconds = parsed;
  }
  return Math.max(0, seconds * 1000);
}

function describeSlackFailure(error: unknown): string {
  if (error instanceof SlackCallError) return error.message;
  const candidate = asObject(error);
  if (candidate) {
    const data = asObject(candidate.data);
    const apiError =
      typeof candidate.error === 'string'
        ? candidate.error
        : data && typeof data.error === 'string'
          ? data.error
          : undefined;
    if (apiError !== undefined) return `Slack API error: ${apiError}`;
    if (typeof candidate.status === 'number') {
      return `Slack request failed with HTTP ${candidate.status}`;
    }
  }
  return 'Slack request failed';
}

/**
 * Invoke a Slack Web API method, retrying rate-limited responses using the
 * server's Retry-After value. Platform failures are thrown as SlackCallError
 * with only the API error code (never response bodies or tokens).
 */
export async function callSlack<T extends { ok?: boolean; error?: string }>(
  call: () => Promise<T>,
  options: SlackRetryOptions = {},
): Promise<T> {
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 4));
  const maxRetryDelayMs = Math.max(0, options.maxRetryDelayMs ?? 60_000);
  const sleep =
    options.sleep ??
    ((ms: number) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, ms);
      return promise;
    });

  for (let attempt = 1; ; attempt += 1) {
    if (options.signal?.aborted) throw new SlackCallError('Request was cancelled');

    let response: T | undefined;
    let failure: unknown;
    try {
      response = await call();
    } catch (error) {
      failure = error;
    }
    if (failure === undefined && response !== undefined) {
      if (response.ok !== false) return response;
      failure = new SlackCallError(`Slack API error: ${response.error ?? 'unknown'}`);
    }

    const delayMs = extractRateLimitMs(failure, response);
    if (delayMs === null) {
      if (failure instanceof SlackCallError) throw failure;
      throw new SlackCallError(describeSlackFailure(failure));
    }
    if (attempt >= maxAttempts) {
      throw new SlackCallError('Slack is rate limiting requests; try again later');
    }
    if (delayMs > maxRetryDelayMs) {
      throw new SlackCallError('Slack rate limit wait is too long; try again later');
    }
    await sleep(delayMs);
  }
}

export type VerifiedRequester = {
  userId: string;
  teamId: string;
  isGuest: boolean;
};

export type RequesterDecision =
  | { allowed: true; requester: VerifiedRequester }
  | { allowed: false; reason: string };

export type AccessAction = 'read' | 'write';

export type ConversationAccessRequest = {
  ctx: ToolContext;
  channelId: string;
  action: AccessAction;
  threadTs?: string;
};

export type AccessDecision =
  | {
      allowed: true;
      requester: VerifiedRequester;
      channel: SlackChannelRecord;
      isCurrentConversation: boolean;
    }
  | { allowed: false; reason: string };

export type AccessController = {
  verifyRequester(ctx: ToolContext): Promise<RequesterDecision>;
  checkAccess(request: ConversationAccessRequest): Promise<AccessDecision>;
};

export type AccessDeps = {
  client: SlackApi;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  maxRetryDelayMs?: number;
};

const SLACK_ID_PATTERN = /^[A-Z0-9]+$/;
const SLACK_TS_PATTERN = /^\d+\.\d+$/;

function baseRetry(options: AccessDeps, ctx: ToolContext): SlackRetryOptions {
  return {
    signal: ctx.signal,
    sleep: options.sleep,
    maxAttempts: options.maxAttempts,
    maxRetryDelayMs: options.maxRetryDelayMs,
  };
}

/**
 * Single authority for conversation access. Every conversation tool asks this
 * controller; anything that cannot be positively verified is denied.
 */
export function createAccessController(deps: AccessDeps): AccessController {
  async function verifyRequester(ctx: ToolContext): Promise<RequesterDecision> {
    if (!SLACK_ID_PATTERN.test(ctx.userId) || !SLACK_ID_PATTERN.test(ctx.teamId)) {
      return { allowed: false, reason: 'Requester could not be verified' };
    }

    let response: SlackApiResponse<{ user?: SlackUserRecord }>;
    try {
      response = await callSlack(
        () => deps.client.users.info({ user: ctx.userId }),
        baseRetry(deps, ctx),
      );
    } catch {
      return { allowed: false, reason: 'Requester could not be verified' };
    }

    const user = response.user;
    if (!user || user.id !== ctx.userId) {
      return { allowed: false, reason: 'Requester could not be verified' };
    }
    if (user.deleted === true || user.is_bot === true || user.is_app_user === true) {
      return { allowed: false, reason: 'Requester is not an active workspace member' };
    }
    if (typeof user.team_id !== 'string' || user.team_id !== ctx.teamId) {
      return { allowed: false, reason: 'Requester is not a member of this workspace' };
    }

    const isGuest =
      user.is_restricted === true ||
      user.is_ultra_restricted === true ||
      user.is_guest === true ||
      user.is_ext_shared === true;

    return {
      allowed: true,
      requester: { userId: ctx.userId, teamId: ctx.teamId, isGuest },
    };
  }

  async function checkAccess(request: ConversationAccessRequest): Promise<AccessDecision> {
    const requesterDecision = await verifyRequester(request.ctx);
    if (!requesterDecision.allowed) return requesterDecision;

    if (!SLACK_ID_PATTERN.test(request.channelId)) {
      return { allowed: false, reason: 'Invalid conversation' };
    }
    if (request.threadTs !== undefined && !SLACK_TS_PATTERN.test(request.threadTs)) {
      return { allowed: false, reason: 'Invalid thread' };
    }

    const ctx = request.ctx;
    const isCurrentConversation = request.channelId === ctx.channelId;

    if (requesterDecision.requester.isGuest && !isCurrentConversation) {
      return { allowed: false, reason: 'Guest users can only access the current conversation' };
    }

    let response: SlackApiResponse<{ channel?: SlackChannelRecord }>;
    try {
      response = await callSlack(
        () => deps.client.conversations.info({ channel: request.channelId }),
        baseRetry(deps, ctx),
      );
    } catch {
      return { allowed: false, reason: 'Conversation could not be verified' };
    }

    const channel = response.channel;
    if (!channel || channel.id !== request.channelId) {
      return { allowed: false, reason: 'Conversation could not be verified' };
    }

    const restricted =
      channel.is_private === true ||
      channel.is_im === true ||
      channel.is_mpim === true ||
      channel.is_group === true;

    if (!isCurrentConversation && restricted) {
      return {
        allowed: false,
        reason: 'Private channels and direct messages can only be accessed from that conversation',
      };
    }
    if (request.action === 'write' && channel.is_archived === true) {
      return { allowed: false, reason: 'Conversation is archived' };
    }

    return {
      allowed: true,
      requester: requesterDecision.requester,
      channel,
      isCurrentConversation,
    };
  }

  return { verifyRequester, checkAccess };
}
