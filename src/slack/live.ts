import type { AgentEvent, PlanStep } from '../contracts';
import {
  chunkMrkdwn,
  createSecretRedactor,
  escapeMrkdwn,
  markdownToMrkdwn,
  redactSecrets,
  type SecretRedactor,
} from './format';

export const STOP_ACTION_ID = 'chatgpt_stop';
export const SLACK_SECTION_LIMIT = 3000;
export const SLACK_BLOCK_LIMIT = 50;
export const DEFAULT_MIN_EDIT_INTERVAL_MS = 800;
const DEFAULT_MAX_RATE_LIMIT_RETRIES = 5;
const DEFAULT_MAX_TOOL_LINES = 20;

export type SlackApiResult = {
  ok?: boolean;
  ts?: string;
  channel?: string;
  error?: string;
  [key: string]: unknown;
};

export type SlackBlock = {
  type: string;
  [key: string]: unknown;
};

export type SlackPostMessageArgs = {
  channel: string;
  thread_ts?: string;
  text: string;
  blocks?: SlackBlock[];
  unfurl_links?: boolean;
  unfurl_media?: boolean;
};

export type SlackUpdateArgs = {
  channel: string;
  ts: string;
  text: string;
  blocks?: SlackBlock[];
};

export type SlackApi = {
  chat: {
    postMessage(args: SlackPostMessageArgs): Promise<SlackApiResult>;
    update(args: SlackUpdateArgs): Promise<SlackApiResult>;
  };
};

export type TokenUsage = {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
};

export type ModelPricing = {
  inputPerMillionUsd: number;
  /** Defaults to inputPerMillionUsd when omitted. */
  cachedInputPerMillionUsd?: number;
  outputPerMillionUsd: number;
};

export type LiveReplyOptions = {
  client: SlackApi;
  channel: string;
  threadTs: string;
  requesterId: string;
  runId: string;
  /** Displayed in the final footer; defaults to "ChatGPT". */
  model?: string;
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Optional parent cancellation signal (timeouts etc.). */
  signal?: AbortSignal;
  secrets?: readonly string[];
  minEditIntervalMs?: number;
  /** Slack section text limit; clamped to 3000. */
  maxMessageLength?: number;
  maxToolLines?: number;
  pricing?: ModelPricing;
  estimateCost?: (usage: TokenUsage) => number | undefined;
  maxRateLimitRetries?: number;
  onCancel?: () => void;
};

export type LiveReplyStatus = 'done' | 'error' | 'cancelled' | 'slack_failed';
export type LiveReplyOutcome = 'done' | 'error' | 'cancelled';
export type AgentErrorCode =
  | 'auth'
  | 'rate_limit'
  | 'context'
  | 'cancelled'
  | 'backend';

export type LiveReplyResult = {
  status: LiveReplyStatus;
  outcome: LiveReplyOutcome;
  /** Redacted raw answer text (Markdown as emitted by the model). */
  finalText: string;
  errorCode?: AgentErrorCode;
  errorMessage?: string;
  durationMs: number;
  model: string;
  usage?: TokenUsage;
  estimatedCostUsd?: number;
  messageTs?: string;
  delivered: boolean;
  slackError?: string;
  sessionId?: string;
  plan: PlanStep[];
};

type ToolEntry = {
  id: string;
  parentId?: string;
  name: string;
  label: string;
  state: 'running' | 'ok' | 'failed';
  detail?: string;
};

type Outcome =
  | { kind: 'done' }
  | { kind: 'cancelled' }
  | { kind: 'error'; code: AgentErrorCode; message: string };

type MessageView = {
  blocks: SlackBlock[];
  fallbackText: string;
};

type OverflowResult =
  | { kind: 'ok' }
  | { kind: 'retry' }
  | { kind: 'failed'; error: unknown };

class SlackApiError extends Error {
  readonly data: SlackApiResult;

  constructor(result: SlackApiResult) {
    super(result.error ?? 'Slack API error');
    this.name = 'SlackApiError';
    this.data = result;
  }
}

const ABORTED = Symbol('aborted');

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseRetryAfterMs(raw: unknown, nowMs: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(0, Math.ceil(raw * 1000));
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return Math.max(0, Math.ceil(Number(trimmed) * 1000));
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) {
      return Math.max(0, parsed - nowMs);
    }
  }
  return 1000;
}

function rateLimitRetryAfterMs(source: unknown, nowMs: number): number | null {
  const root = asRecord(source);
  if (!root) return null;
  const data = asRecord(root.data);
  const metadata =
    asRecord(data?.response_metadata) ?? asRecord(root.response_metadata);
  const headers = asRecord(root.headers) ?? asRecord(data?.headers);
  const errorCode = root.error ?? data?.error;
  const status = root.status ?? root.statusCode ?? data?.status;
  const rateLimited =
    errorCode === 'ratelimited' ||
    errorCode === 'rate_limited' ||
    root.code === 'slack_webapi_rate_limited_error' ||
    root.code === 429 ||
    status === 429;
  const headerValue = headers?.['retry-after'] ?? headers?.['Retry-After'];
  const raw =
    root.retryAfter ??
    root.retry_after ??
    data?.retryAfter ??
    data?.retry_after ??
    metadata?.retry_after ??
    metadata?.retryAfter ??
    headerValue;
  if (!rateLimited && raw === undefined) return null;
  return parseRetryAfterMs(raw, nowMs);
}

function describeError(err: unknown): string {
  if (err instanceof Error && err.message.length > 0) return err.message;
  const record = asRecord(err);
  if (record && typeof record.error === 'string') return record.error;
  if (typeof err === 'string' && err.length > 0) return err;
  return 'Slack request failed';
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.name === 'TimeoutError')
  );
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 1) return '…';
  return `${text.slice(0, max - 1)}…`;
}

function formatCount(value: number): string {
  const safe = Math.max(0, Math.round(value));
  return String(safe).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function sectionBlock(text: string): SlackBlock {
  return { type: 'section', text: { type: 'mrkdwn', text } };
}

function contextBlock(text: string): SlackBlock {
  return { type: 'context', elements: [{ type: 'mrkdwn', text }] };
}

function stopActionsBlock(runId: string): SlackBlock {
  return {
    type: 'actions',
    elements: [
      {
        type: 'button',
        action_id: STOP_ACTION_ID,
        style: 'danger',
        text: { type: 'plain_text', text: 'Stop', emoji: true },
        value: runId,
      },
    ],
  };
}

const ERROR_FALLBACKS: Record<AgentErrorCode, string> = {
  auth: 'Authentication failed',
  rate_limit: 'ChatGPT rate limit reached',
  context: 'Conversation context is too large',
  cancelled: 'Cancelled',
  backend: 'ChatGPT backend error',
};

export class LiveReply {
  readonly runId: string;
  readonly requesterId: string;

  private readonly client: SlackApi;
  private readonly channel: string;
  private readonly threadTs: string;
  private readonly model: string;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly secrets: readonly string[];
  private readonly minEditIntervalMs: number;
  private readonly maxMessageLength: number;
  private readonly maxToolLines: number;
  private readonly pricing?: ModelPricing;
  private readonly estimateCost?: (usage: TokenUsage) => number | undefined;
  private readonly maxRateLimitRetries: number;
  private readonly onCancel?: () => void;
  private readonly redactor: SecretRedactor;
  private readonly controller = new AbortController();
  private externalAbort?: () => void;

  private phase: 'idle' | 'running' | 'final' | 'finished' = 'idle';
  private startedAt = 0;
  private finishing = false;
  private outcome?: Outcome;
  private cancelRequested = false;
  private cancelledByUser = false;
  private sessionId?: string;
  private statusLine = '';
  private planSteps: PlanStep[] = [];
  private hasPlan = false;
  private tools: ToolEntry[] = [];
  private usage?: TokenUsage;
  private answerSource = '';
  private redactorFlushed = false;
  private durationMs = 0;
  private estimatedCostUsd?: number;
  private finalFooterLine = '';

  private messageTs?: string;
  private overflowTs: string[] = [];

  private dirty = false;
  private writerPromise: Promise<void> | null = null;
  private nextEditAt = 0;
  private rateLimitedUntil = 0;
  private rateLimitAttempts = 0;
  private wakeResolvers = new Set<() => void>();

  private finalPending = false;
  private deliveredFinal = false;
  private usePostFallback = false;
  private slackFailedRunning = false;
  private slackError?: string;
  private result?: LiveReplyResult;

  constructor(options: LiveReplyOptions) {
    this.runId = options.runId;
    this.requesterId = options.requesterId;
    this.client = options.client;
    this.channel = options.channel;
    this.threadTs = options.threadTs;
    this.model = options.model ?? 'ChatGPT';
    this.now = options.now;
    this.sleep =
      options.sleep ??
      ((ms: number) => {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, ms);
        return promise;
      });
    this.secrets = [...(options.secrets ?? [])];
    this.minEditIntervalMs = Math.max(
      0,
      options.minEditIntervalMs ?? DEFAULT_MIN_EDIT_INTERVAL_MS,
    );
    this.maxMessageLength = Math.min(
      SLACK_SECTION_LIMIT,
      Math.max(32, options.maxMessageLength ?? SLACK_SECTION_LIMIT),
    );
    this.maxToolLines = Math.max(1, options.maxToolLines ?? DEFAULT_MAX_TOOL_LINES);
    this.pricing = options.pricing;
    this.estimateCost = options.estimateCost;
    this.maxRateLimitRetries = Math.max(
      0,
      options.maxRateLimitRetries ?? DEFAULT_MAX_RATE_LIMIT_RETRIES,
    );
    this.onCancel = options.onCancel;
    this.redactor = createSecretRedactor({ secrets: this.secrets });

    const external = options.signal;
    if (external) {
      if (external.aborted) {
        this.cancelRequested = true;
        this.controller.abort();
      } else {
        const listener = () => {
          if (this.phase === 'finished') return;
          this.cancelRequested = true;
          this.controller.abort();
        };
        external.addEventListener('abort', listener, { once: true });
        this.externalAbort = () =>
          external.removeEventListener('abort', listener);
      }
    }
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /**
   * Request cancellation. Only the Slack user who started the run may stop it;
   * returns true when the request was accepted.
   */
  requestStop(userId: string): boolean {
    if (userId !== this.requesterId) return false;
    if (this.phase !== 'running' || this.finishing) return false;
    if (this.cancelRequested || this.controller.signal.aborted) return false;
    this.cancelRequested = true;
    this.cancelledByUser = true;
    this.controller.abort();
    this.onCancel?.();
    return true;
  }

  async consume(events: AsyncIterable<AgentEvent>): Promise<LiveReplyResult> {
    if (this.phase !== 'idle') {
      throw new Error('LiveReply can only consume a single run');
    }
    this.phase = 'running';
    this.startedAt = this.now();

    // Post the initial placeholder (status + Stop button) before streaming.
    this.dirty = true;
    await this.kickWriter();

    if (this.cancelRequested) {
      this.setOutcomeCancelled();
    }

    const iterator = events[Symbol.asyncIterator]();
    let iteratorClosed = false;
    const closeIterator = () => {
      if (iteratorClosed) return;
      iteratorClosed = true;
      try {
        const returned = iterator.return?.();
        if (returned && typeof returned.then === 'function') {
          void returned.then(
            () => undefined,
            () => undefined,
          );
        }
      } catch {
        // The backend iterator is best-effort to close.
      }
    };

    try {
      while (!this.finishing) {
        if (this.cancelRequested) {
          closeIterator();
          this.setOutcomeCancelled();
          break;
        }
        const next = await this.nextOrAbort(iterator);
        if (next === ABORTED) {
          closeIterator();
          this.setOutcomeCancelled();
          break;
        }
        if (next.done) {
          if (this.cancelRequested) {
            this.setOutcomeCancelled();
          } else {
            this.setOutcomeError(
              'backend',
              'Run ended without a final response.',
            );
          }
          break;
        }
        const terminal = this.handleEvent(next.value);
        if (terminal) break;
        this.requestRender();
      }
    } catch (err) {
      if (this.cancelRequested || isAbortError(err)) {
        this.setOutcomeCancelled();
      } else {
        this.setOutcomeError(
          'backend',
          err instanceof Error && err.message.length > 0
            ? err.message
            : 'Run failed.',
        );
      }
    } finally {
      closeIterator();
      if (!this.finishing) {
        if (this.cancelRequested) this.setOutcomeCancelled();
        else this.setOutcomeError('backend', 'Run ended without a final response.');
      }
      this.detachExternalAbort();
    }

    return this.finalize();
  }

  private detachExternalAbort(): void {
    if (this.externalAbort) {
      this.externalAbort();
      this.externalAbort = undefined;
    }
  }

  private nextOrAbort(
    iterator: AsyncIterator<AgentEvent>,
  ): Promise<IteratorResult<AgentEvent> | typeof ABORTED> {
    if (this.signal.aborted) return Promise.resolve(ABORTED);
    const { promise, resolve, reject } = Promise.withResolvers<
      IteratorResult<AgentEvent> | typeof ABORTED
    >();
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolve(ABORTED);
    };
    this.signal.addEventListener('abort', onAbort, { once: true });
    iterator.next().then(
      (result) => {
        this.signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        resolve(result);
      },
      (err: unknown) => {
        this.signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        reject(err);
      },
    );
    return promise;
  }

  private sanitizeLine(text: string, max: number): string {
    const redacted = redactSecrets(text, this.secrets);
    const collapsed = redacted.replace(/\s+/g, ' ').trim();
    return truncate(escapeMrkdwn(collapsed), max);
  }

  private handleEvent(event: AgentEvent): boolean {
    switch (event.type) {
      case 'session':
        this.sessionId = event.sessionId;
        return false;
      case 'status':
        this.statusLine = this.sanitizeLine(event.text, 600);
        return false;
      case 'text_delta':
        this.answerSource += this.redactor.push(event.text);
        return false;
      case 'reasoning':
        return false;
      case 'plan':
        this.hasPlan = true;
        this.planSteps = event.steps.map((step) => ({
          text: this.sanitizeLine(step.text, 500),
          status:
            step.status === 'done' ||
            step.status === 'active' ||
            step.status === 'pending'
              ? step.status
              : 'pending',
        }));
        return false;
      case 'tool_start': {
        const id = this.sanitizeLine(event.id, 120);
        const existing = this.tools.find((tool) => tool.id === id);
        const name = this.sanitizeLine(event.name, 120);
        const label = this.sanitizeLine(
          event.label.length > 0 ? event.label : event.name,
          200,
        );
        const parentId =
          event.parentId !== undefined
            ? this.sanitizeLine(event.parentId, 120)
            : undefined;
        if (existing) {
          existing.name = name;
          existing.label = label;
          existing.parentId = parentId;
          existing.state = 'running';
          existing.detail = undefined;
        } else {
          this.tools.push({
            id,
            parentId,
            name,
            label,
            state: 'running',
          });
        }
        return false;
      }
      case 'tool_end': {
        const id = this.sanitizeLine(event.id, 120);
        const tool = this.tools.find((entry) => entry.id === id);
        if (tool) {
          tool.state = event.ok ? 'ok' : 'failed';
          tool.detail =
            event.detail !== undefined && event.detail.length > 0
              ? this.sanitizeLine(event.detail, 160)
              : undefined;
        }
        return false;
      }
      case 'usage':
        this.usage = {
          inputTokens: Math.max(0, Math.round(event.inputTokens)),
          cachedInputTokens: Math.max(0, Math.round(event.cachedInputTokens)),
          outputTokens: Math.max(0, Math.round(event.outputTokens)),
        };
        return false;
      case 'done':
        if (this.cancelRequested) {
          this.setOutcomeCancelled();
          return true;
        }
        this.captureFinalText(event.finalText);
        this.finishing = true;
        this.outcome = { kind: 'done' };
        return true;
      case 'error':
        if (event.code === 'cancelled' || this.cancelRequested) {
          this.setOutcomeCancelled();
        } else {
          this.setOutcomeError(event.code, event.message);
        }
        return true;
      default:
        return false;
    }
  }

  private captureFinalText(finalText: string): void {
    if (finalText.length > 0) {
      // Discard any held stream fragment; finalText is authoritative.
      this.redactorFlushed = true;
      this.redactor.flush();
      this.answerSource = redactSecrets(finalText, this.secrets);
    } else {
      this.flushRedactor();
    }
  }

  private flushRedactor(): void {
    if (this.redactorFlushed) return;
    this.redactorFlushed = true;
    this.answerSource += this.redactor.flush();
  }

  private setOutcomeCancelled(): void {
    if (this.outcome) return;
    this.finishing = true;
    this.cancelRequested = true;
    this.outcome = { kind: 'cancelled' };
  }

  private setOutcomeError(code: AgentErrorCode, message: string): void {
    if (this.outcome) return;
    this.finishing = true;
    const safeMessage = truncate(
      escapeMrkdwn(
        message.length > 0 ? redactSecrets(message, this.secrets) : ERROR_FALLBACKS[code],
      ).replace(/\s+/g, ' '),
      400,
    );
    this.outcome = {
      kind: 'error',
      code,
      message: safeMessage.length > 0 ? safeMessage : ERROR_FALLBACKS[code],
    };
  }

  private requestRender(): void {
    if (this.finalPending || this.phase === 'finished') return;
    if (this.slackFailedRunning) return;
    this.dirty = true;
    void this.kickWriter();
  }

  private kickWriter(): Promise<void> {
    if (this.writerPromise) return this.writerPromise;
    const wrapped = this.writerLoop().finally(() => {
      if (this.writerPromise === wrapped) {
        this.writerPromise = null;
      }
    });
    this.writerPromise = wrapped;
    return wrapped;
  }

  private async writerLoop(): Promise<void> {
    while (this.dirty) {
      const isFinal = this.finalPending;
      const now = this.now();
      const rateWait = Math.max(0, this.rateLimitedUntil - now);
      const throttleWait = isFinal
        ? 0
        : Math.max(0, this.nextEditAt - now);
      const wait = Math.max(rateWait, throttleWait);
      if (wait > 0) {
        if (rateWait > 0) {
          // Retry-After is mandatory; never skip it even for the final edit.
          await this.sleep(wait);
        } else {
          await this.interruptibleSleep(wait);
        }
      }
      if (!this.dirty) break;
      this.dirty = false;
      const writeFinal = this.finalPending;
      const status = await this.performWrite(writeFinal);
      if (status === 'retry') {
        this.dirty = true;
      } else if (status === 'failed') {
        // If a streaming write failed while finalization was already pending,
        // still make one attempt with the final view.
        this.dirty = this.finalPending && !writeFinal;
      }
    }
  }

  private interruptibleSleep(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    let settled = false;
    const wake = () => {
      if (settled) return;
      settled = true;
      this.wakeResolvers.delete(wake);
      resolve();
    };
    this.wakeResolvers.add(wake);
    this.sleep(ms).then(wake, wake);
    return promise;
  }

  private assertSlackOk(result: SlackApiResult): void {
    if (result.ok === false) {
      throw new SlackApiError(result);
    }
  }

  private registerRateLimit(retryAfterMs: number): boolean {
    this.rateLimitAttempts += 1;
    if (this.rateLimitAttempts > this.maxRateLimitRetries) return false;
    this.rateLimitedUntil = Math.max(
      this.rateLimitedUntil,
      this.now() + retryAfterMs,
    );
    return true;
  }

  private recordSlackFailure(err: unknown): void {
    this.slackError = describeError(err);
    if (!this.finalPending) {
      this.slackFailedRunning = true;
    }
  }

  private async performWrite(
    writeFinal: boolean,
  ): Promise<'ok' | 'retry' | 'failed'> {
    const views = this.renderViews();
    const primary = views[0];
    if (!primary) return 'ok';

    for (;;) {
      const usePost = this.usePostFallback || this.messageTs === undefined;
      try {
        if (usePost) {
          const result = await this.client.chat.postMessage({
            channel: this.channel,
            thread_ts: this.threadTs,
            text: primary.fallbackText,
            blocks: primary.blocks,
            unfurl_links: false,
            unfurl_media: false,
          });
          this.assertSlackOk(result);
          if (typeof result.ts !== 'string' || result.ts.length === 0) {
            throw new Error('Slack did not return a message timestamp');
          }
          this.messageTs = result.ts;
          this.usePostFallback = false;
        } else {
          const ts = this.messageTs;
          if (ts === undefined) {
            throw new Error('Missing Slack message timestamp');
          }
          const result = await this.client.chat.update({
            channel: this.channel,
            ts,
            text: primary.fallbackText,
            blocks: primary.blocks,
          });
          this.assertSlackOk(result);
        }
      } catch (err) {
        const retryAfterMs = rateLimitRetryAfterMs(err, this.now());
        if (retryAfterMs !== null) {
          if (this.registerRateLimit(retryAfterMs)) return 'retry';
          this.recordSlackFailure(err);
          return 'failed';
        }
        if (writeFinal && !usePost) {
          // The original message may have been deleted: fall back to posting a
          // fresh thread reply so the final state is still delivered.
          this.usePostFallback = true;
          continue;
        }
        this.recordSlackFailure(err);
        return 'failed';
      }

      const overflow = await this.syncOverflow(views.slice(1));
      if (overflow.kind === 'retry') return 'retry';
      if (overflow.kind === 'failed') {
        this.recordSlackFailure(overflow.error);
        if (writeFinal) this.deliveredFinal = true;
        return 'failed';
      }

      this.rateLimitAttempts = 0;
      this.rateLimitedUntil = 0;
      this.slackFailedRunning = false;
      this.slackError = undefined;
      this.nextEditAt = this.now() + this.minEditIntervalMs;
      if (writeFinal) this.deliveredFinal = true;
      return 'ok';
    }
  }

  private async syncOverflow(views: MessageView[]): Promise<OverflowResult> {
    for (let i = 0; i < views.length; i++) {
      const view = views[i];
      if (!view) continue;
      const existingTs = this.overflowTs[i];
      try {
        if (existingTs !== undefined) {
          const result = await this.client.chat.update({
            channel: this.channel,
            ts: existingTs,
            text: view.fallbackText,
            blocks: view.blocks,
          });
          this.assertSlackOk(result);
        } else {
          const result = await this.client.chat.postMessage({
            channel: this.channel,
            thread_ts: this.threadTs,
            text: view.fallbackText,
            blocks: view.blocks,
            unfurl_links: false,
            unfurl_media: false,
          });
          this.assertSlackOk(result);
          if (typeof result.ts !== 'string' || result.ts.length === 0) {
            throw new Error('Slack did not return a message timestamp');
          }
          this.overflowTs[i] = result.ts;
        }
      } catch (err) {
        const retryAfterMs = rateLimitRetryAfterMs(err, this.now());
        if (retryAfterMs !== null) {
          if (this.registerRateLimit(retryAfterMs)) return { kind: 'retry' };
          return { kind: 'failed', error: err };
        }
        return { kind: 'failed', error: err };
      }
    }

    while (this.overflowTs.length > views.length) {
      const ts = this.overflowTs.pop();
      if (ts === undefined) continue;
      try {
        await this.client.chat.update({
          channel: this.channel,
          ts,
          text: 'ChatGPT response continued above.',
          blocks: [sectionBlock('_(continued above)_')],
        });
      } catch {
        // Best-effort cleanup of stale continuation messages.
      }
    }
    return { kind: 'ok' };
  }

  private renderPlanSection(): string | null {
    if (!this.hasPlan || this.planSteps.length === 0) return null;
    const icons: Record<PlanStep['status'], string> = {
      done: '✅',
      active: '🔄',
      pending: '⬜',
    };
    const lines = this.planSteps.map(
      (step, index) => `${index + 1}. ${icons[step.status]} ${step.text}`,
    );
    return truncate(`*Plan*\n${lines.join('\n')}`, SLACK_SECTION_LIMIT);
  }

  private renderToolsSection(): string | null {
    if (this.tools.length === 0) return null;
    const byId = new Map<string, ToolEntry>();
    for (const tool of this.tools) byId.set(tool.id, tool);

    const children = new Map<string | undefined, ToolEntry[]>();
    for (const tool of this.tools) {
      let parent = tool.parentId;
      if (parent !== undefined && (!byId.has(parent) || parent === tool.id)) {
        parent = undefined;
      }
      const list = children.get(parent);
      if (list) list.push(tool);
      else children.set(parent, [tool]);
    }

    const lines: string[] = [];
    const visited = new Set<string>();
    const renderNode = (tool: ToolEntry, depth: number): void => {
      if (visited.has(tool.id)) return;
      visited.add(tool.id);
      const indent = depth === 0 ? '' : `${'  '.repeat(depth)}↳ `;
      const icon =
        tool.state === 'running' ? '⏳' : tool.state === 'ok' ? '✅' : '❌';
      const detail = tool.detail ? ` — ${tool.detail}` : '';
      lines.push(`${indent}${icon} ${tool.label}${detail}`);
      if (depth < 8) {
        for (const child of children.get(tool.id) ?? []) {
          renderNode(child, depth + 1);
        }
      }
    };

    for (const root of children.get(undefined) ?? []) renderNode(root, 0);
    for (const tool of this.tools) {
      if (!visited.has(tool.id)) renderNode(tool, 0);
    }

    let shown = lines;
    if (lines.length > this.maxToolLines) {
      const hidden = lines.length - this.maxToolLines;
      shown = [
        `_… ${hidden} earlier tool ${hidden === 1 ? 'line' : 'lines'}_`,
        ...lines.slice(-this.maxToolLines),
      ];
    }
    return truncate(`*Tools*\n${shown.join('\n')}`, SLACK_SECTION_LIMIT);
  }

  private computeCost(usage: TokenUsage): number | undefined {
    if (this.estimateCost) return this.estimateCost(usage);
    const pricing = this.pricing;
    if (!pricing) return undefined;
    const cached = Math.min(usage.cachedInputTokens, usage.inputTokens);
    const uncached = Math.max(0, usage.inputTokens - cached);
    const cachedPrice =
      pricing.cachedInputPerMillionUsd ?? pricing.inputPerMillionUsd;
    return (
      (uncached * pricing.inputPerMillionUsd +
        cached * cachedPrice +
        usage.outputTokens * pricing.outputPerMillionUsd) /
      1_000_000
    );
  }

  private buildFinalFooterLine(): string {
    const outcome = this.outcome ?? { kind: 'done' as const };
    let statusText: string;
    switch (outcome.kind) {
      case 'done':
        statusText = 'Done';
        break;
      case 'cancelled':
        statusText = this.cancelledByUser ? 'Stopped' : 'Cancelled';
        break;
      case 'error':
        statusText = `Error: ${outcome.message}`;
        break;
    }

    const parts: string[] = [
      statusText,
      `${(this.durationMs / 1000).toFixed(1)}s`,
    ];
    parts.push(
      this.model === 'ChatGPT' ? 'ChatGPT' : `ChatGPT (${this.model})`,
    );
    if (this.usage) {
      const cachedPart =
        this.usage.cachedInputTokens > 0
          ? ` (${formatCount(this.usage.cachedInputTokens)} cached)`
          : '';
      parts.push(
        `Tokens: ${formatCount(this.usage.inputTokens)} in${cachedPart} / ${formatCount(
          this.usage.outputTokens,
        )} out`,
      );
    }
    if (this.estimatedCostUsd !== undefined) {
      parts.push(`~$${this.estimatedCostUsd.toFixed(4)}`);
    }
    return truncate(parts.join(' · '), 600);
  }

  private buildFallbackText(answer: string): string {
    if (answer.length > 0) {
      const plain = this.answerSource.replace(/\s+/g, ' ').trim();
      if (plain.length > 0) {
        return truncate(`ChatGPT: ${escapeMrkdwn(redactSecrets(plain, this.secrets))}`, 240);
      }
    }
    return this.finalPending ? 'ChatGPT response' : 'ChatGPT is responding…';
  }

  private renderViews(): MessageView[] {
    const plan = this.renderPlanSection();
    const tools = this.renderToolsSection();
    const fixedBlocks: SlackBlock[] = [];
    if (plan !== null) fixedBlocks.push(sectionBlock(plan));
    if (tools !== null) fixedBlocks.push(sectionBlock(tools));

    const answer = markdownToMrkdwn(this.answerSource, {
      secrets: this.secrets,
    });
    const answerChunks =
      answer.length > 0 ? chunkMrkdwn(answer, this.maxMessageLength) : [];

    const statusBlock = contextBlock(
      this.finalPending
        ? this.finalFooterLine
        : this.statusLine.length > 0
          ? this.statusLine
          : 'Working…',
    );
    const actionsBlock = this.finalPending ? null : stopActionsBlock(this.runId);
    const trailingBlocks = actionsBlock
      ? [statusBlock, actionsBlock]
      : [statusBlock];

    const primaryCapacity = Math.max(
      0,
      SLACK_BLOCK_LIMIT - fixedBlocks.length - trailingBlocks.length,
    );
    const primaryAnswer = answerChunks.slice(0, primaryCapacity);
    const primaryBlocks = [
      ...fixedBlocks,
      ...primaryAnswer.map(sectionBlock),
      ...trailingBlocks,
    ];
    const primaryFallback = this.buildFallbackText(answer);
    const views: MessageView[] = [
      { blocks: primaryBlocks, fallbackText: primaryFallback },
    ];

    let index = primaryCapacity;
    while (index < answerChunks.length) {
      const part = answerChunks.slice(index, index + SLACK_BLOCK_LIMIT);
      views.push({
        blocks: part.map(sectionBlock),
        fallbackText: 'ChatGPT response (continued)',
      });
      index += SLACK_BLOCK_LIMIT;
    }
    return views;
  }

  private wakeAll(): void {
    for (const wake of [...this.wakeResolvers]) wake();
    this.wakeResolvers.clear();
  }

  private async finalize(): Promise<LiveReplyResult> {
    if (this.result) return this.result;
    this.phase = 'final';
    if (!this.outcome) {
      if (this.cancelRequested) this.setOutcomeCancelled();
      else this.setOutcomeError('backend', 'Run ended without a final response.');
    }
    const outcome = this.outcome ?? { kind: 'done' as const };
    this.outcome = outcome;

    this.flushRedactor();
    this.durationMs = Math.max(0, this.now() - this.startedAt);
    this.estimatedCostUsd = this.usage
      ? this.computeCost(this.usage)
      : undefined;
    this.finalFooterLine = this.buildFinalFooterLine();

    this.finalPending = true;
    this.slackFailedRunning = false;
    this.dirty = true;
    this.wakeAll();
    await this.kickWriter();

    const delivered = this.deliveredFinal;
    const status: LiveReplyStatus = delivered ? outcome.kind : 'slack_failed';
    this.phase = 'finished';
    const result: LiveReplyResult = {
      status,
      outcome: outcome.kind,
      finalText: this.answerSource,
      ...(outcome.kind === 'error'
        ? { errorCode: outcome.code, errorMessage: outcome.message }
        : {}),
      durationMs: this.durationMs,
      model: this.model,
      ...(this.usage ? { usage: this.usage } : {}),
      ...(this.estimatedCostUsd !== undefined
        ? { estimatedCostUsd: this.estimatedCostUsd }
        : {}),
      ...(this.messageTs !== undefined ? { messageTs: this.messageTs } : {}),
      delivered,
      ...(this.slackError !== undefined ? { slackError: this.slackError } : {}),
      ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
      plan: this.planSteps,
    };
    this.result = result;
    return result;
  }
}

export function createLiveReply(options: LiveReplyOptions): LiveReply {
  return new LiveReply(options);
}
