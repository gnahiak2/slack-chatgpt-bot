import { randomUUID } from 'node:crypto';
import type { types as SlackTypes } from '@slack/bolt';
import { z } from 'zod';
import type { ApprovalRequest, ToolContext } from './contracts';

type SlackBlock = SlackTypes.KnownBlock;

export const APPROVAL_EXPIRY_MS = 5 * 60_000;

export const APPROVAL_ACTION_IDS = {
  approve: 'chatgpt_approval_approve',
  cancel: 'chatgpt_approval_cancel',
  always: 'chatgpt_approval_always',
} as const;

const SECTION_TEXT_LIMIT = 3000;
const MAX_MESSAGE_BLOCKS = 50;
const STATIC_CARD_BLOCKS = 4;
const MAX_ARGUMENT_BLOCKS = MAX_MESSAGE_BLOCKS - STATIC_CARD_BLOCKS;
const ARGUMENTS_PREFIX = '*Arguments*\n';
const USED_RETENTION_MS = 60 * 60_000;

type TimerHandle = ReturnType<typeof setTimeout>;
type ScheduleTimer = (callback: () => void, delayMs: number) => TimerHandle;
type CancelTimer = (handle: TimerHandle) => void;

export type ApprovalSlackClient = {
  chat: {
    postMessage(params: {
      channel: string;
      thread_ts?: string;
      text: string;
      blocks: SlackBlock[];
      unfurl_links?: boolean;
      unfurl_media?: boolean;
    }): Promise<{ ok?: boolean; ts?: string; channel?: string; error?: string }>;
    update?(params: {
      channel: string;
      ts: string;
      text: string;
      blocks?: SlackBlock[];
    }): Promise<{ ok?: boolean; error?: string }>;
  };
};

export type ApprovalDenialReason =
  | 'aborted'
  | 'expired'
  | 'cancelled'
  | 'post_failed'
  | 'secret_arguments'
  | 'unserializable_arguments'
  | 'arguments_too_large'
  | 'unauthorized'
  | 'wrong_channel'
  | 'wrong_message'
  | 'wrong_team'
  | 'always_allow_unavailable'
  | 'always_allow_failed';

export type ApprovalResult =
  | { approved: true; via: 'approve' | 'always_allow' }
  | { approved: false; reason: ApprovalDenialReason; message: string };

export type ApprovalActionDenialReason =
  | ApprovalDenialReason
  | 'unknown_action'
  | 'invalid_payload'
  | 'unknown_approval'
  | 'already_resolved';

export type ApprovalActionOutcome =
  | { status: 'approved'; id: string; via: 'approve' | 'always_allow' }
  | { status: 'denied'; id?: string; reason: ApprovalActionDenialReason; message: string };

export type ApprovalRegistryOptions = {
  client: ApprovalSlackClient;
  now: () => number;
  /** When set, cards include an Always allow button and this persists the grant. */
  onAlwaysAllow?: (request: ApprovalRequest, ctx: ToolContext) => void | Promise<void>;
  /** Optional per-request gate for showing the Always allow button. Defaults to always allowed. */
  alwaysAllowAvailable?: (request: ApprovalRequest, ctx: ToolContext) => boolean | Promise<boolean>;
  expiryMs?: number;
  newId?: () => string;
  scheduleTimeout?: ScheduleTimer;
  cancelTimeout?: CancelTimer;
};

const DENIAL_MESSAGES: Record<ApprovalDenialReason, string> = {
  aborted: 'Approval cancelled because the run was stopped.',
  expired: 'Approval expired before a decision was made.',
  cancelled: 'Approval was cancelled by the requester.',
  post_failed: 'Approval card could not be posted to Slack.',
  secret_arguments: 'Approval refused: the arguments appear to contain a secret.',
  unserializable_arguments: 'Approval refused: the arguments could not be serialized for display.',
  arguments_too_large: 'Approval refused: the arguments are too large to show in full.',
  unauthorized: 'Only the requester can answer this approval.',
  wrong_channel: 'This approval belongs to a different channel.',
  wrong_message: 'This approval belongs to a different message.',
  wrong_team: 'This approval belongs to a different workspace.',
  always_allow_unavailable: 'Always allow is not available for this approval.',
  always_allow_failed: 'Approval could not be saved as always allowed.',
};

const ACTION_DENIAL_MESSAGES: Record<ApprovalActionDenialReason, string> = {
  ...DENIAL_MESSAGES,
  unknown_action: 'Unrecognized approval action.',
  invalid_payload: 'The approval action was malformed.',
  unknown_approval: 'This approval is no longer pending.',
  already_resolved: 'This approval has already been used.',
};

function denied(reason: ApprovalDenialReason): ApprovalResult {
  return { approved: false, reason, message: DENIAL_MESSAGES[reason] };
}

function deniedAction(reason: ApprovalActionDenialReason, id?: string): ApprovalActionOutcome {
  const outcome: ApprovalActionOutcome = {
    status: 'denied',
    reason,
    message: ACTION_DENIAL_MESSAGES[reason],
  };
  if (id !== undefined) outcome.id = id;
  return outcome;
}

function defaultScheduleTimeout(callback: () => void, delayMs: number): TimerHandle {
  const handle = setTimeout(callback, delayMs);
  (handle as unknown as { unref?: () => void }).unref?.();
  return handle;
}

function escapeSlackMrkdwn(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function truncate(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, Math.max(0, maxChars - 3)).join('')}...`;
}

function escapedCharLength(char: string): number {
  if (char === '&') return 5;
  if (char === '<' || char === '>') return 4;
  return char.length;
}

function splitEscapedText(
  text: string,
  firstPrefixLength: number,
  sectionLimit: number,
  maxChunks: number,
): string[] | null {
  if (text.length > maxChunks * sectionLimit) return null;
  const chunks: string[] = [];
  let current = '';
  let currentEscapedLength = 0;
  let budget = sectionLimit - firstPrefixLength;
  for (const char of text) {
    const charLength = escapedCharLength(char);
    if (currentEscapedLength + charLength > budget) {
      chunks.push(current);
      if (chunks.length > maxChunks) return null;
      current = '';
      currentEscapedLength = 0;
      budget = sectionLimit;
    }
    current += char;
    currentEscapedLength += charLength;
  }
  if (current.length > 0 || chunks.length === 0) {
    chunks.push(current);
    if (chunks.length > maxChunks) return null;
  }
  return chunks;
}

function isSensitiveKey(key: string): boolean {
  const normalized = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  const words = normalized.split(/[^a-z0-9]+/).filter(Boolean);
  if (
    words.some((word) =>
      [
        'token',
        'secret',
        'password',
        'passwd',
        'authorization',
        'cookie',
        'credential',
        'credentials',
      ].includes(word),
    )
  ) {
    return true;
  }
  for (let index = 0; index < words.length - 1; index += 1) {
    const pair = `${words[index]}_${words[index + 1]}`;
    if (
      [
        'api_key',
        'access_key',
        'secret_key',
        'private_key',
        'client_secret',
        'access_token',
        'refresh_token',
        'auth_token',
        'id_token',
        'session_id',
      ].includes(pair)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Secret-like value patterns shared by approval-argument refusal and Slack
 * output redaction. Keep these non-global so `.test()` is stateless.
 */
export const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9_-])xox[a-zA-Z][-.][A-Za-z0-9.-]+/,
  /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]+/,
  /bearer[ \t]+[A-Za-z0-9._~+/=-]+/i,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]{0,64}PRIVATE KEY-----/,
  /-----BEGIN [A-Z ]{0,64}PRIVATE KEY-----[\s\S]*?-----END [A-Z ]{0,64}PRIVATE KEY-----/,
  /:\/\/[^/\s:@]+:[^/\s@]+@/,
  /[?&](?:access_token|api_key|key|secret|password|signature|sig)=[^&\s#]+/i,
];

type ArgumentInspection = { unserializable: boolean; secret: boolean };

function inspectArgumentValue(
  value: unknown,
  seen: Set<object>,
  sensitive: boolean,
): ArgumentInspection {
  if (sensitive && value !== null && value !== undefined && value !== '') {
    return { unserializable: false, secret: true };
  }
  if (typeof value === 'string') {
    return {
      unserializable: false,
      secret: SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value)),
    };
  }
  if (value === null || typeof value === 'boolean') {
    return { unserializable: false, secret: false };
  }
  if (typeof value === 'number') {
    return { unserializable: !Number.isFinite(value), secret: false };
  }
  if (typeof value !== 'object') {
    return { unserializable: true, secret: false };
  }
  if (seen.has(value)) {
    return { unserializable: true, secret: false };
  }
  seen.add(value);
  let unserializable = false;
  let secret = false;
  try {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        if (!(index in value)) {
          unserializable = true;
          continue;
        }
        const child = inspectArgumentValue(value[index], seen, false);
        unserializable ||= child.unserializable;
        secret ||= child.secret;
      }
    } else {
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        return { unserializable: true, secret: false };
      }
      for (const [key, childValue] of Object.entries(value)) {
        const child = inspectArgumentValue(childValue, seen, isSensitiveKey(key));
        unserializable ||= child.unserializable;
        secret ||= child.secret;
      }
    }
  } finally {
    seen.delete(value);
  }
  return { unserializable, secret };
}

type ArgumentsRenderResult =
  | { ok: true; blocks: SlackBlock[] }
  | {
      ok: false;
      reason: 'secret_arguments' | 'unserializable_arguments' | 'arguments_too_large';
    };

function renderApprovalArguments(args: unknown): ArgumentsRenderResult {
  const inspection = inspectArgumentValue(args, new Set(), false);
  if (inspection.unserializable) {
    return { ok: false, reason: 'unserializable_arguments' };
  }
  if (inspection.secret) {
    return { ok: false, reason: 'secret_arguments' };
  }
  let serialized: string;
  try {
    const result: unknown = JSON.stringify(args, null, 2);
    if (typeof result !== 'string') {
      return { ok: false, reason: 'unserializable_arguments' };
    }
    serialized = result;
  } catch {
    return { ok: false, reason: 'unserializable_arguments' };
  }
  const chunks = splitEscapedText(
    serialized,
    ARGUMENTS_PREFIX.length,
    SECTION_TEXT_LIMIT,
    MAX_ARGUMENT_BLOCKS,
  );
  if (!chunks) return { ok: false, reason: 'arguments_too_large' };
  const blocks: SlackBlock[] = chunks.map((chunk, index) => ({
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: `${index === 0 ? ARGUMENTS_PREFIX : ''}${escapeSlackMrkdwn(chunk)}`,
    },
  }));
  return { ok: true, blocks };
}

function buildSummaryText(request: ApprovalRequest, ctx: ToolContext): string {
  const title = escapeSlackMrkdwn(truncate(request.title || 'Tool approval', 120));
  const tool = escapeSlackMrkdwn(truncate(request.tool, 60));
  const server = request.server
    ? `${escapeSlackMrkdwn(truncate(request.server, 60))}/`
    : '';
  const runId = escapeSlackMrkdwn(truncate(ctx.runId, 60));
  const userId = escapeSlackMrkdwn(truncate(ctx.userId, 60));
  const lines = [
    `*${title}*`,
    `Tool: ${server}${tool}`,
    `Run: ${runId}`,
    `Requested by: ${userId}`,
  ];
  if (request.readOnlyHint === true) {
    lines.push('Server claims this tool is read-only (unverified).');
  }
  return lines.join('\n');
}

function formatExpiry(expiryMs: number): string {
  if (expiryMs >= 60_000 && expiryMs % 60_000 === 0) {
    const minutes = expiryMs / 60_000;
    return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  }
  const seconds = Math.max(1, Math.round(expiryMs / 1000));
  return `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
}

function buildApprovalCardBlocks(params: {
  id: string;
  request: ApprovalRequest;
  ctx: ToolContext;
  argumentBlocks: SlackBlock[];
  allowAlways: boolean;
  expiryMs: number;
}): SlackBlock[] {
  const { id, request, ctx, argumentBlocks, allowAlways, expiryMs } = params;
  const buttons: SlackTypes.ActionsBlockElement[] = [
    {
      type: 'button',
      text: { type: 'plain_text', text: 'Approve' },
      style: 'primary',
      action_id: APPROVAL_ACTION_IDS.approve,
      value: id,
    },
    {
      type: 'button',
      text: { type: 'plain_text', text: 'Cancel' },
      style: 'danger',
      action_id: APPROVAL_ACTION_IDS.cancel,
      value: id,
    },
  ];
  if (allowAlways) {
    buttons.push({
      type: 'button',
      text: { type: 'plain_text', text: 'Always allow' },
      action_id: APPROVAL_ACTION_IDS.always,
      value: id,
    });
  }
  return [
    {
      type: 'header',
      text: { type: 'plain_text', text: 'Approval required' },
    },
    {
      type: 'section',
      text: { type: 'mrkdwn', text: buildSummaryText(request, ctx) },
    },
    ...argumentBlocks,
    { type: 'actions', elements: buttons },
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: `Expires in ${formatExpiry(expiryMs)}. Only the requester can answer.`,
        },
      ],
    },
  ];
}

type PendingApproval = {
  id: string;
  request: ApprovalRequest;
  ctx: ToolContext;
  channelId: string;
  messageTs: string;
  expiresAt: number;
  allowAlways: boolean;
  claim(): boolean;
  finalize(result: ApprovalResult, updateCard: boolean): Promise<void>;
};

const actionBodySchema = z.object({
  type: z.string().optional(),
  team_id: z.string().optional(),
  team: z.object({ id: z.string().optional() }).optional(),
  user: z.object({ id: z.string().optional() }).optional(),
  channel: z.object({ id: z.string().optional() }).optional(),
  container: z
    .object({ channel_id: z.string().optional(), message_ts: z.string().optional() })
    .optional(),
  message: z.object({ ts: z.string().optional() }).optional(),
  action: z.object({ action_id: z.string().optional(), value: z.string().optional() }).optional(),
  actions: z.array(z.object({ action_id: z.string().optional(), value: z.string().optional() })).optional(),
});

function parseActionBody(body: unknown): {
  actionId?: string;
  approvalId?: string;
  userId?: string;
  teamId?: string;
  channelId?: string;
  messageTs?: string;
} {
  const parsed = actionBodySchema.safeParse(body);
  if (!parsed.success) return {};
  const payload = parsed.data;
  const action = payload.action ?? payload.actions?.[0];
  const actionId = action?.action_id;
  const approvalId = action?.value;
  const userId = payload.user?.id;
  const teamId = payload.team_id ?? payload.team?.id;
  const channelId = payload.channel?.id ?? payload.container?.channel_id;
  const messageTs = payload.message?.ts ?? payload.container?.message_ts;
  return {
    actionId: actionId && actionId.length > 0 ? actionId : undefined,
    approvalId: approvalId && approvalId.length > 0 ? approvalId : undefined,
    userId: userId && userId.length > 0 ? userId : undefined,
    teamId: teamId && teamId.length > 0 ? teamId : undefined,
    channelId: channelId && channelId.length > 0 ? channelId : undefined,
    messageTs: messageTs && messageTs.length > 0 ? messageTs : undefined,
  };
}

export class ApprovalRegistry {
  private readonly client: ApprovalSlackClient;
  private readonly now: () => number;
  private readonly onAlwaysAllow?: (request: ApprovalRequest, ctx: ToolContext) => void | Promise<void>;
  private readonly alwaysAllowAvailable?: (
    request: ApprovalRequest,
    ctx: ToolContext,
  ) => boolean | Promise<boolean>;
  private readonly expiryMs: number;
  private readonly newId: () => string;
  private readonly scheduleTimeout: ScheduleTimer;
  private readonly cancelTimeout: CancelTimer;
  private readonly pending = new Map<string, PendingApproval>();
  private readonly used = new Map<string, number>();

  constructor(options: ApprovalRegistryOptions) {
    this.client = options.client;
    this.now = options.now;
    this.onAlwaysAllow = options.onAlwaysAllow;
    this.alwaysAllowAvailable = options.alwaysAllowAvailable;
    this.expiryMs = options.expiryMs ?? APPROVAL_EXPIRY_MS;
    this.newId = options.newId ?? randomUUID;
    this.scheduleTimeout = options.scheduleTimeout ?? defaultScheduleTimeout;
    this.cancelTimeout =
      options.cancelTimeout ?? ((handle) => clearTimeout(handle));
  }

  requestApproval(request: ApprovalRequest, ctx: ToolContext): Promise<ApprovalResult> {
    return this.request(request, ctx);
  }

  async approve(request: ApprovalRequest, ctx: ToolContext): Promise<boolean> {
    const result = await this.request(request, ctx);
    return result.approved;
  }

  approverFor(ctx: ToolContext): (request: ApprovalRequest) => Promise<boolean> {
    return (request) => this.approve(request, ctx);
  }

  private pruneUsed(currentTime: number): void {
    for (const [id, expiresAt] of this.used) {
      if (currentTime >= expiresAt + USED_RETENTION_MS) this.used.delete(id);
    }
  }

  private async request(request: ApprovalRequest, ctx: ToolContext): Promise<ApprovalResult> {
    if (ctx.signal.aborted) return denied('aborted');
    const startedAt = this.now();
    this.pruneUsed(startedAt);
    const renderedArgs = renderApprovalArguments(request.args);
    if (!renderedArgs.ok) {
      return denied(renderedArgs.reason);
    }

    const id = this.newId();
    const expiresAt = startedAt + this.expiryMs;
    let allowAlways = this.onAlwaysAllow !== undefined;
    if (allowAlways && this.alwaysAllowAvailable) {
      try {
        allowAlways = (await this.alwaysAllowAvailable(request, ctx)) === true;
      } catch {
        allowAlways = false;
      }
    }
    const blocks = buildApprovalCardBlocks({
      id,
      request,
      ctx,
      argumentBlocks: renderedArgs.blocks,
      allowAlways,
      expiryMs: this.expiryMs,
    });
    const fallbackTitle = escapeSlackMrkdwn(truncate(request.title || 'Tool approval', 200));
    const deferredResult = Promise.withResolvers<ApprovalResult>();

    let settled = false;
    let finalResult: ApprovalResult | undefined;
    let timerHandle: TimerHandle | undefined;
    let record: PendingApproval;

    const claim = (): boolean => {
      if (settled) return false;
      settled = true;
      if (timerHandle !== undefined) {
        this.cancelTimeout(timerHandle);
        timerHandle = undefined;
      }
      ctx.signal.removeEventListener('abort', onAbort);
      if (this.pending.get(id) === record) this.pending.delete(id);
      this.used.set(id, expiresAt);
      return true;
    };

    const finalize = async (result: ApprovalResult, updateCard: boolean): Promise<void> => {
      finalResult = result;
      deferredResult.resolve(result);
      if (updateCard && record.messageTs.length > 0) {
        await this.updateResolvedCard(record, result);
      }
    };

    const onAbort = (): void => {
      if (claim()) void finalize(denied('aborted'), true);
    };

    record = {
      id,
      request,
      ctx,
      channelId: ctx.channelId,
      messageTs: '',
      expiresAt,
      allowAlways,
      claim,
      finalize,
    };

    ctx.signal.addEventListener('abort', onAbort, { once: true });
    timerHandle = this.scheduleTimeout(
      () => {
        if (claim()) void finalize(denied('expired'), true);
      },
      Math.max(0, expiresAt - this.now()),
    );

    let posted: { ok?: boolean; ts?: string } | undefined;
    try {
      posted = await this.client.chat.postMessage({
        channel: ctx.channelId,
        thread_ts: ctx.threadTs,
        text: `Approval required: ${fallbackTitle}`,
        blocks,
        unfurl_links: false,
        unfurl_media: false,
      });
    } catch {
      if (claim()) await finalize(denied('post_failed'), false);
      return deferredResult.promise;
    }

    if (!posted || posted.ok === false || typeof posted.ts !== 'string' || posted.ts.length === 0) {
      if (claim()) await finalize(denied('post_failed'), false);
      return deferredResult.promise;
    }

    record.messageTs = posted.ts;
    if (!settled) {
      this.pending.set(id, record);
    } else if (finalResult) {
      // The run ended while the card was still being posted; reflect that on the card.
      void this.updateResolvedCard(record, finalResult);
    }
    return deferredResult.promise;
  }

  async handleAction(body: unknown): Promise<ApprovalActionOutcome> {
    const payload = parseActionBody(body);
    let decision: 'approve' | 'cancel' | 'always' | undefined;
    if (payload.actionId === APPROVAL_ACTION_IDS.approve) decision = 'approve';
    else if (payload.actionId === APPROVAL_ACTION_IDS.cancel) decision = 'cancel';
    else if (payload.actionId === APPROVAL_ACTION_IDS.always) decision = 'always';
    if (!decision) return deniedAction('unknown_action');
    if (!payload.approvalId) return deniedAction('invalid_payload');

    const id = payload.approvalId;
    const pending = this.pending.get(id);
    if (!pending) {
      const usedExpiresAt = this.used.get(id);
      if (usedExpiresAt !== undefined) {
        return deniedAction(this.now() >= usedExpiresAt ? 'expired' : 'already_resolved', id);
      }
      return deniedAction('unknown_approval', id);
    }

    const currentTime = this.now();
    if (currentTime >= pending.expiresAt) {
      if (pending.claim()) await pending.finalize(denied('expired'), true);
      return deniedAction('expired', id);
    }

    if (payload.userId !== pending.ctx.userId) {
      return deniedAction('unauthorized', id);
    }
    if (payload.teamId !== undefined && payload.teamId !== pending.ctx.teamId) {
      return deniedAction('wrong_team', id);
    }
    if (payload.channelId !== pending.channelId) {
      return deniedAction('wrong_channel', id);
    }
    if (payload.messageTs !== pending.messageTs) {
      return deniedAction('wrong_message', id);
    }

    if (decision === 'always') {
      const onAlwaysAllow = this.onAlwaysAllow;
      if (!pending.allowAlways || !onAlwaysAllow) {
        return deniedAction('always_allow_unavailable', id);
      }
      if (!pending.claim()) return deniedAction('already_resolved', id);
      try {
        await onAlwaysAllow(pending.request, pending.ctx);
      } catch {
        await pending.finalize(denied('always_allow_failed'), true);
        return deniedAction('always_allow_failed', id);
      }
      await pending.finalize({ approved: true, via: 'always_allow' }, true);
      return { status: 'approved', id, via: 'always_allow' };
    }

    if (!pending.claim()) return deniedAction('already_resolved', id);
    if (decision === 'cancel') {
      await pending.finalize(denied('cancelled'), true);
      return deniedAction('cancelled', id);
    }
    await pending.finalize({ approved: true, via: 'approve' }, true);
    return { status: 'approved', id, via: 'approve' };
  }

  private async updateResolvedCard(
    record: PendingApproval,
    result: ApprovalResult,
  ): Promise<void> {
    const chat = this.client.chat;
    if (typeof chat.update !== 'function') return;
    const approved = result.approved;
    const outcomeText = approved
      ? result.via === 'always_allow'
        ? 'Approved (always allowed)'
        : 'Approved'
      : result.message;
    const blocks: SlackBlock[] = [
      {
        type: 'header',
        text: { type: 'plain_text', text: approved ? 'Approval approved' : 'Approval denied' },
      },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: buildSummaryText(record.request, record.ctx) },
      },
      {
        type: 'context',
        elements: [{ type: 'mrkdwn', text: escapeSlackMrkdwn(outcomeText) }],
      },
    ];
    try {
      await chat.update({
        channel: record.channelId,
        ts: record.messageTs,
        text: approved ? 'Approval approved' : `Approval denied: ${result.message}`,
        blocks,
      });
    } catch {
      // The decision is already recorded; a failed card refresh must not change it.
    }
  }
}

export function createApprovalRegistry(options: ApprovalRegistryOptions): ApprovalRegistry {
  return new ApprovalRegistry(options);
}
