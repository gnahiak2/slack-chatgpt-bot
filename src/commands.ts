import { z } from 'zod';
import type { Effort } from './contracts';
import {
  EFFORTS,
  type ModelChoice,
  type SlackMessage,
  type UsersInfoFn,
  handleConfigureCommand,
  type ChannelSettingsStore,
} from './channels';
import { buildConnectorsCard } from './connectorViews';
import type { ConnectorService } from './connectors';
import { isValidOpenAiApiKey } from './credentials';
import { KnowledgeError, type KnowledgeBase } from './knowledge';
import type { MemoryService, MemoryNote } from './memory';
import type { ParticipationController } from './participation';
import type { ScheduleService, Schedule } from './schedules';
import { formatSkillList, type SkillInspection } from './skills';
import { escapeMrkdwn, neutralizeMentions, redactSecrets } from './slack/format';
import { JsonStore } from './store';
import {
  formatBudget,
  formatStats,
  type BudgetScopeStatus,
  type BudgetStatus,
  type UsageTracker,
} from './usage';

// ---------------------------------------------------------------------------
// Shared Slack shapes and safe output helpers
// ---------------------------------------------------------------------------

export type CommandBlock = Record<string, unknown>;

export type CommandModalView = {
  type: 'modal';
  callback_id: string;
  private_metadata?: string;
  title: { type: 'plain_text'; text: string };
  submit?: { type: 'plain_text'; text: string };
  close?: { type: 'plain_text'; text: string };
  blocks: CommandBlock[];
};

export type CommandReply = {
  text: string;
  blocks?: CommandBlock[];
  /** Every command result is private to the requesting user. */
  ephemeral: true;
};

export type CommandOutcome =
  | { kind: 'reply'; reply: CommandReply }
  | { kind: 'modal'; view: CommandModalView }
  | { kind: 'noop' };

const SLACK_SECTION_MAX_CHARS = 3000;
const SLACK_MESSAGE_MAX_BLOCKS = 50;
const SLACK_MODAL_MAX_BLOCKS = 100;
const SLACK_OPTION_MAX_TEXT = 75;
const SLACK_BUTTON_MAX_TEXT = 75;
const MAX_MODEL_NAME_LENGTH = 75;
const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const SLACK_USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_PERSONAL_BUDGET_USD = 100_000;

export const DEFAULT_PREFERENCE_VALUE = '__default__';

export type UserPreferences = {
  model?: string;
  effort?: Effort;
};

/**
 * Structural view of the shared preferences store in src/prefs.ts. Only these
 * two methods are used. `get` may be sync or async and `set` replaces the
 * user's stored preferences with the supplied patch while preserving omitted
 * fields when the implementation merges.
 */
export type PreferencesStore = {
  get(userId: string): UserPreferences | undefined | Promise<UserPreferences | undefined>;
  set(userId: string, update: { model?: string; effort?: Effort }): unknown;
};

export type CommandModelAccess = {
  status(userId: string): { connected: boolean; label: string };
};

export type CommandChatGptAuth = {
  begin(userId: string): Promise<{ authorizeUrl: string; expiresAt: number }>;
  complete(userId: string, callbackUrl: string): Promise<{ label: string }>;
  cancel(userId: string): void;
  remove(userId: string): Promise<void>;
};

export type CommandCredentialActions = {
  save(userId: string, apiKey: string): Promise<unknown>;
  remove(userId: string): Promise<boolean>;
};

export type CommandRunInput = {
  teamId: string;
  userId: string;
  channelId: string;
  threadTs: string;
  messageTs: string;
  isDm: boolean;
  prompt: string;
  files?: string[];
  model?: string;
  effort?: Effort;
  fork?: { fromThreadTs: string };
  research?: boolean;
  scheduled?: boolean;
};

export type CommandRunService = {
  start(input: CommandRunInput): Promise<unknown>;
  resetThread(input: { userId: string; channelId: string; threadTs: string }): Promise<void>;
  /** Optional user-wide reset used by slash commands that have no thread context. */
  resetUser?(userId: string): Promise<void>;
};

export type CommandSkillsService = {
  inspect(userId: string): Promise<SkillInspection>;
};

export type CommandConfigureDependencies = {
  store: ChannelSettingsStore;
  usersInfo: UsersInfoFn;
};

export type CommandDependencies = {
  runService: CommandRunService;
  prefs: PreferencesStore;
  modelAccess: CommandModelAccess;
  credentials: CommandCredentialActions;
  /** ChatGPT plan Sign in with ChatGPT actions; absent disables the option. */
  chatGptAuth?: CommandChatGptAuth;
  /** Whether a Slack user may use Sign in with ChatGPT. */
  chatGptLoginAllowed?: (userId: string) => boolean;
  usage: Pick<UsageTracker, 'getStats' | 'getBudgetStatus'>;
  budgetOverrides: PersonalBudgetStore;
  configure: CommandConfigureDependencies;
  connectors: Pick<ConnectorService, 'list'>;
  knowledge: Pick<KnowledgeBase, 'add' | 'list' | 'remove'>;
  memory: Pick<MemoryService, 'notesFor'>;
  schedules: Pick<ScheduleService, 'listForUser'>;
  participation: Pick<ParticipationController, 'handleMuteCommand'>;
  skills: CommandSkillsService;
  listModels?: (userId: string) => Promise<readonly ModelChoice[]>;
  botUserId?: string;
};

export type CommandContext = {
  teamId: string;
  userId: string;
  channelId: string;
  threadTs: string;
  messageTs: string;
  isDm: boolean;
  triggerId?: string;
};

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 1) return text.slice(0, Math.max(0, maxLength));
  return `${text.slice(0, maxLength - 1)}…`;
}

function plainText(text: string): { type: 'plain_text'; text: string; emoji: false } {
  return { type: 'plain_text', text: truncateText(text, SLACK_BUTTON_MAX_TEXT), emoji: false };
}

function escapeUserText(text: string, maxLength: number): string {
  return truncateText(escapeMrkdwn(neutralizeMentions(text)), maxLength);
}

/**
 * Recursively redact secret-looking strings in a Slack payload. Applied to
 * every reply, modal and App Home view as a final fail-closed pass.
 */
export function redactDeep<T>(value: T): T {
  const seen = new WeakSet<object>();
  const walk = (input: unknown): unknown => {
    if (typeof input === 'string') return redactSecrets(input);
    if (Array.isArray(input)) return input.map((item) => walk(item));
    if (input && typeof input === 'object') {
      const object = input as Record<string, unknown>;
      if (seen.has(object)) return object;
      seen.add(object);
      const output: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(object)) {
        output[key] = walk(child);
      }
      return output;
    }
    return input;
  };
  return walk(value) as T;
}

function sectionBlock(text: string): CommandBlock {
  return {
    type: 'section',
    text: { type: 'mrkdwn', text: truncateText(text, SLACK_SECTION_MAX_CHARS) },
  };
}

/**
 * Ensure a Slack message payload respects Slack's section text and message
 * block limits. Strings are redacted first.
 */
export function sanitizeMessagePayload(
  text: string,
  blocks: readonly CommandBlock[] | undefined,
  maxBlocks = SLACK_MESSAGE_MAX_BLOCKS,
): { text: string; blocks?: CommandBlock[] } {
  const safeText = truncateText(redactSecrets(text), SLACK_SECTION_MAX_CHARS);
  if (!blocks) return { text: safeText };
  const limited = Math.max(1, Math.min(maxBlocks, SLACK_MODAL_MAX_BLOCKS));
  const out: CommandBlock[] = [];
  for (const rawBlock of blocks) {
    if (out.length >= limited) break;
    const block = redactDeep(rawBlock);
    if (block.type === 'section' && typeof block.text === 'object' && block.text !== null) {
      if ('text' in block.text && typeof block.text.text === 'string') {
        block.text.text = truncateText(block.text.text, SLACK_SECTION_MAX_CHARS);
      }
    }
    if (block.type === 'header' || block.type === 'context') {
      out.push(block);
      continue;
    }
    out.push(block);
  }
  return { text: safeText, blocks: out };
}

function makeReply(
  text: string,
  blocks?: readonly CommandBlock[],
): CommandReply {
  const payload = sanitizeMessagePayload(text, blocks);
  return {
    text: payload.text,
    ...(payload.blocks ? { blocks: payload.blocks } : {}),
    ephemeral: true,
  };
}

function replyOutcome(text: string, blocks?: readonly CommandBlock[]): CommandOutcome {
  return { kind: 'reply', reply: makeReply(text, blocks) };
}

function sanitizeModalView(view: CommandModalView): CommandModalView {
  const safe = redactDeep(view);
  safe.blocks = safe.blocks.slice(0, SLACK_MODAL_MAX_BLOCKS);
  return safe;
}

/**
 * Pack lines into section blocks while staying within block and character
 * limits. Returns the number of lines not shown.
 */
function packLines(
  header: string | undefined,
  lines: readonly string[],
  maxBlocks: number,
): { blocks: CommandBlock[]; hiddenLines: number } {
  const blocks: CommandBlock[] = [];
  let index = 0;
  let current = header && header.length > 0 ? header : '';
  let hasLines = false;

  const flushCurrent = (): boolean => {
    if (current.length === 0) return true;
    if (blocks.length >= maxBlocks) return false;
    blocks.push(sectionBlock(current));
    current = '';
    hasLines = false;
    return true;
  };

  while (index < lines.length && blocks.length < maxBlocks) {
    const line = truncateText(lines[index]!, 1000);
    const separator = current.length > 0 ? '\n' : '';
    if (current.length + separator.length + line.length <= SLACK_SECTION_MAX_CHARS) {
      current += separator + line;
      hasLines = true;
      index++;
      continue;
    }
    if (hasLines) {
      if (!flushCurrent()) break;
      continue;
    }
    if (current.length > 0) {
      if (!flushCurrent()) break;
      continue;
    }
    current = truncateText(line, SLACK_SECTION_MAX_CHARS);
    hasLines = true;
    index++;
  }
  if (current.length > 0 && blocks.length < maxBlocks) {
    blocks.push(sectionBlock(current));
  }
  return { blocks, hiddenLines: Math.max(0, lines.length - index) };
}

function buildListReply(
  header: string,
  lines: readonly string[],
  emptyText: string,
): CommandReply {
  if (lines.length === 0) return makeReply(emptyText);
  if (lines.length === 1 && lines[0] === emptyText) {
    return makeReply(emptyText);
  }
  const maxBlocks = SLACK_MESSAGE_MAX_BLOCKS - 2;
  const { blocks, hiddenLines } = packLines(header, lines, maxBlocks);
  if (hiddenLines > 0 && blocks.length < SLACK_MESSAGE_MAX_BLOCKS) {
    blocks.push(
      sectionBlock(`_…and ${hiddenLines} more item${hiddenLines === 1 ? '' : 's'}._`),
    );
  }
  const fullText = truncateText(`${header}\n${lines.join('\n')}`, SLACK_SECTION_MAX_CHARS);
  return makeReply(fullText, blocks);
}

// ---------------------------------------------------------------------------
// Personal budget overrides (durable)
// ---------------------------------------------------------------------------

const personalBudgetRecordSchema = z
  .object({
    limitUsd: z.number().finite().min(0).max(MAX_PERSONAL_BUDGET_USD).nullable(),
  })
  .strict();

export type PersonalBudgetRecord = z.infer<typeof personalBudgetRecordSchema>;

export type PersonalBudgetStoreOptions = {
  filePath: string;
  storeName?: string;
};

function assertUserIdKey(userId: string): void {
  if (typeof userId !== 'string' || !SLACK_USER_ID_PATTERN.test(userId)) {
    throw new Error('Invalid Slack user id');
  }
}

function assertPersonalBudgetLimit(limitUsd: number | null): void {
  if (limitUsd === null) return;
  if (
    typeof limitUsd !== 'number' ||
    !Number.isFinite(limitUsd) ||
    limitUsd < 0 ||
    limitUsd > MAX_PERSONAL_BUDGET_USD
  ) {
    throw new RangeError(
      `Personal budget must be a number between 0 and ${MAX_PERSONAL_BUDGET_USD} USD`,
    );
  }
}

/**
 * Small durable store for per-user monthly budget overrides. `get` returns
 * `undefined` when the user has no override, a number for an explicit monthly
 * limit, or `null` when the user explicitly disabled the personal budget.
 */
export class PersonalBudgetStore {
  private readonly store: JsonStore<PersonalBudgetRecord>;
  /**
   * Live view of the overrides. Wiring can pass this object directly as
   * `BudgetSettings.personalByUser` to a long-lived UsageTracker; changes made
   * through this store are observed without rebuilding the tracker.
   */
  readonly live: Record<string, number | null> = {};

  constructor(options: PersonalBudgetStoreOptions) {
    this.store = new JsonStore({
      name: options.storeName ?? 'personal-budgets',
      filePath: options.filePath,
      schema: personalBudgetRecordSchema,
    });
    for (const [userId, record] of Object.entries(this.store.snapshot())) {
      this.live[userId] = record.limitUsd;
    }
  }

  get(userId: string): number | null | undefined {
    assertUserIdKey(userId);
    return Object.prototype.hasOwnProperty.call(this.live, userId)
      ? this.live[userId]
      : undefined;
  }

  async set(userId: string, limitUsd: number | null): Promise<number | null> {
    assertUserIdKey(userId);
    assertPersonalBudgetLimit(limitUsd);
    const validated = personalBudgetRecordSchema.parse({ limitUsd });
    await this.store.set(userId, validated);
    this.live[userId] = validated.limitUsd;
    return validated.limitUsd;
  }

  async clear(userId: string): Promise<boolean> {
    assertUserIdKey(userId);
    const removed = await this.store.delete(userId);
    delete this.live[userId];
    return removed;
  }

  /** Live object for `BudgetSettings.personalByUser`. */
  liveOverrides(): Readonly<Record<string, number | null>> {
    return this.live;
  }

  /** Snapshot suitable for inspection or tests. */
  overrides(): Record<string, number | null> {
    return { ...this.live };
  }
}

export function createPersonalBudgetStore(
  options: PersonalBudgetStoreOptions,
): PersonalBudgetStore {
  return new PersonalBudgetStore(options);
}

// ---------------------------------------------------------------------------
// Message command parsing
// ---------------------------------------------------------------------------

export const MESSAGE_COMMANDS = [
  'help',
  'model',
  'effort',
  'stats',
  'budget',
  'memory',
  'tasks',
  'configure',
  'mute',
  'unmute',
  'connectors',
  'skills',
  'knowledge',
  'research',
  'status',
  'restart',
  'fork',
] as const;

export type MessageCommandName = (typeof MESSAGE_COMMANDS)[number];

export type ParsedMessage =
  | { kind: 'empty' }
  | { kind: 'secret_pasted' }
  | { kind: 'unknown_command'; command: string }
  | { kind: 'error'; message: string }
  | { kind: 'command'; command: MessageCommandName; args: string }
  | { kind: 'prompt'; prompt: string; model?: string };

export type ParseMessageOptions = {
  botUserId?: string;
};

export function isValidModelName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_MODEL_NAME_LENGTH &&
    MODEL_NAME_PATTERN.test(value)
  );
}

const AUTH_CALLBACK_URL_PATTERN =
  /http:\/\/127\.0\.0\.1:\d{1,5}\/auth\/callback\?[^\s]*/i;

/** True when the text contains something that looks like a credential. */
export function containsPastedSecret(text: string): boolean {
  return AUTH_CALLBACK_URL_PATTERN.test(text) || redactSecrets(text) !== text;
}

function stripLeadingMention(text: string, botUserId?: string): string {
  if (botUserId) {
    if (!SLACK_USER_ID_PATTERN.test(botUserId)) return text;
    const escaped = botUserId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return text.replace(new RegExp(`^<@${escaped}(?:\\|[^>]*)?>\\s*`), '');
  }
  return text.replace(/^<@[A-Za-z0-9_-]+(?:\|[^>]*)?>\s*/, '');
}

export function parseMessageCommand(
  text: string | null | undefined,
  options: ParseMessageOptions = {},
): ParsedMessage {
  if (typeof text !== 'string') return { kind: 'empty' };
  let trimmed = text.replace(/\r\n?/g, '\n').trim();
  if (trimmed.length === 0) return { kind: 'empty' };
  trimmed = stripLeadingMention(trimmed, options.botUserId).trim();
  if (trimmed.length === 0) return { kind: 'empty' };

  // Refuse credentials pasted into a normal message or a command argument
  // before parsing anything else. The secret is never returned or echoed.
  if (containsPastedSecret(trimmed)) return { kind: 'secret_pasted' };

  if (trimmed.startsWith('!')) {
    const match = /^!([A-Za-z][A-Za-z0-9_-]{0,31})(?:[ \t]+([\s\S]*))?$/.exec(trimmed);
    if (!match) {
      return { kind: 'unknown_command', command: '' };
    }
    const name = match[1]!.toLowerCase();
    const args = (match[2] ?? '').trim();
    if (!(MESSAGE_COMMANDS as readonly string[]).includes(name)) {
      return { kind: 'unknown_command', command: name };
    }
    if ((name === 'mute' || name === 'unmute') && args.length > 0) {
      return { kind: 'error', message: `Use \`!${name}\` with no arguments.` };
    }
    if (name === 'stats' && args.length > 0 && args.toLowerCase() !== 'all') {
      return { kind: 'error', message: 'Use `!stats` or `!stats all`.' };
    }
    return { kind: 'command', command: name as MessageCommandName, args };
  }

  if (/^--model(?:[ \t]|$)/.test(trimmed)) {
    const match = /^--model(?:[ \t]+(\S+))?(?:[ \t]+([\s\S]*))?$/.exec(trimmed);
    const model = match?.[1];
    const prompt = (match?.[2] ?? '').trim();
    if (!model) {
      return {
        kind: 'error',
        message: 'Use `--model <name> <message>` to choose a model for one message.',
      };
    }
    if (!isValidModelName(model)) {
      return {
        kind: 'error',
        message: 'That model name is not valid. Use `--model <name> <message>`.',
      };
    }
    if (prompt.length === 0) {
      return {
        kind: 'error',
        message: 'Add a message after `--model <name>`.',
      };
    }
    return { kind: 'prompt', prompt, model };
  }

  return { kind: 'prompt', prompt: trimmed };
}

// ---------------------------------------------------------------------------
// Slash command parsing
// ---------------------------------------------------------------------------

export const SLASH_COMMANDS = [
  'chatgpt-login',
  'chatgpt-logout',
  'chatgpt-reset',
  'chatgpt-model',
] as const;

export type SlashCommandName = (typeof SLASH_COMMANDS)[number];

export function parseSlashCommand(command: string): SlashCommandName | null {
  if (typeof command !== 'string') return null;
  const normalized = command.trim().replace(/^\/+/, '').toLowerCase();
  return (SLASH_COMMANDS as readonly string[]).includes(normalized)
    ? (normalized as SlashCommandName)
    : null;
}

// ---------------------------------------------------------------------------
// Modals: login, model picker
// ---------------------------------------------------------------------------

export const LOGIN_MODAL_CALLBACK_ID = 'chatgpt_login_modal';
export const LOGIN_API_KEY_BLOCK_ID = 'chatgpt_login_api_key';
export const LOGIN_API_KEY_ACTION_ID = 'chatgpt_login_api_key_input';
export const LOGIN_CHATGPT_ACTION_ID = 'chatgpt_login_continue_chatgpt';
export const CHATGPT_LOGIN_MODAL_CALLBACK_ID = 'chatgpt_login_chatgpt_modal';
export const CHATGPT_LOGIN_CALLBACK_BLOCK_ID = 'chatgpt_login_callback_url';
export const CHATGPT_LOGIN_CALLBACK_ACTION_ID = 'chatgpt_login_callback_url_input';

export const MODEL_MODAL_CALLBACK_ID = 'chatgpt_model_modal';
export const MODEL_SELECT_BLOCK_ID = 'chatgpt_model_block';
export const MODEL_SELECT_ACTION_ID = 'chatgpt_model_select';

export type SlackSelectOption = {
  text: { type: 'plain_text'; text: string; emoji: false };
  value: string;
};

function option(value: string, label: string): SlackSelectOption {
  return {
    text: plainText(truncateText(label, SLACK_OPTION_MAX_TEXT)),
    value: truncateText(value, SLACK_OPTION_MAX_TEXT),
  };
}

export function buildModelSelectOptions(
  current: string | undefined,
  models: readonly ModelChoice[] | undefined,
): SlackSelectOption[] {
  const options: SlackSelectOption[] = [
    option(DEFAULT_PREFERENCE_VALUE, 'Workspace default'),
  ];
  const seen = new Set<string>([DEFAULT_PREFERENCE_VALUE]);
  const add = (model: { id: string; label?: string }): void => {
    if (options.length >= 100) return;
    if (!isValidModelName(model.id)) return;
    if (seen.has(model.id)) return;
    seen.add(model.id);
    const label = model.label?.trim() || model.id;
    options.push(option(model.id, label));
  };
  if (current !== undefined && isValidModelName(current)) add({ id: current });
  for (const model of models ?? []) add(model);
  return options;
}

export function buildEffortSelectOptions(): SlackSelectOption[] {
  const options: SlackSelectOption[] = [
    option(DEFAULT_PREFERENCE_VALUE, 'Workspace default'),
  ];
  for (const effort of EFFORTS) {
    const label = effort === 'xhigh' ? 'Extra high (xhigh)' : effort[0]!.toUpperCase() + effort.slice(1);
    options.push(option(effort, label));
  }
  return options;
}

export function buildLoginModal(
  userId: string,
  options: { chatGptAllowed?: boolean } = {},
): CommandModalView {
  if (!SLACK_USER_ID_PATTERN.test(userId)) {
    throw new Error('Invalid Slack user id');
  }
  const blocks: CommandBlock[] = [];
  if (options.chatGptAllowed === true) {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text:
          'Connect with ChatGPT plan usage, or paste an OpenAI API key below. Each login is stored only by this bot and never shown in Slack messages.',
      },
    });
    blocks.push({
      type: 'actions',
      elements: [
        {
          type: 'button',
          action_id: LOGIN_CHATGPT_ACTION_ID,
          text: plainText('Continue with ChatGPT'),
          style: 'primary',
          value: JSON.stringify({ v: 1, userId }),
        },
      ],
    });
  } else {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text:
          'Paste your OpenAI API key below. It is sent only to this app, stored encrypted at rest, and never shown in Slack messages.',
      },
    });
  }
  blocks.push({
    type: 'input',
    block_id: LOGIN_API_KEY_BLOCK_ID,
    label: plainText('OpenAI API key'),
    hint: plainText('The key starts with sk- and stays private after submission.'),
    element: {
      type: 'plain_text_input',
      action_id: LOGIN_API_KEY_ACTION_ID,
      max_length: 512,
      placeholder: plainText('sk-...'),
    },
  });
  return {
    type: 'modal',
    callback_id: LOGIN_MODAL_CALLBACK_ID,
    private_metadata: JSON.stringify({ v: 1, userId }),
    title: plainText('Connect ChatGPT'),
    submit: plainText('Connect API key'),
    close: plainText('Cancel'),
    blocks,
  };
}

export function buildChatGptLoginModal(
  userId: string,
  authorizeUrl: string,
): CommandModalView {
  if (!SLACK_USER_ID_PATTERN.test(userId)) {
    throw new Error('Invalid Slack user id');
  }
  if (typeof authorizeUrl !== 'string' || authorizeUrl.length === 0) {
    throw new Error('Invalid authorize URL');
  }
  const linkText = `<${authorizeUrl.replace(/&/g, '&amp;')}|Continue with ChatGPT>`;
  return {
    type: 'modal',
    callback_id: CHATGPT_LOGIN_MODAL_CALLBACK_ID,
    private_metadata: JSON.stringify({ v: 1, userId }),
    title: plainText('Continue with ChatGPT'),
    submit: plainText('Connect'),
    close: plainText('Cancel'),
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text:
            'This login is stored encrypted on this bot\'s server, which is run by someone else. OpenAI\'s Sign in with ChatGPT terms currently call for storage and a runtime that only the user controls, so using it here may be against those terms. An API key is the alternative: close this form and use `/chatgpt-login` to paste one.',
        },
      },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: [
            `*Continue with ChatGPT*\n${linkText}`,
            '1. Open the link and approve access with your ChatGPT account.',
            '2. The page will fail to load after approval. That is expected.',
            "3. Copy the full address from your browser's address bar and paste it below.",
          ].join('\n'),
        },
      },
      {
        type: 'input',
        block_id: CHATGPT_LOGIN_CALLBACK_BLOCK_ID,
        label: plainText('Callback address'),
        hint: plainText(
          'Paste the full address from the failed page (it starts with http://127.0.0.1:). It stays private and is never shown in Slack.',
        ),
        element: {
          type: 'plain_text_input',
          action_id: CHATGPT_LOGIN_CALLBACK_ACTION_ID,
          max_length: 2000,
          placeholder: plainText('http://127.0.0.1:1455/auth/callback?code=...'),
        },
      },
    ],
  };
}

export function buildModelFailureModal(userId: string, message: string): CommandModalView {
  if (!SLACK_USER_ID_PATTERN.test(userId)) {
    throw new Error('Invalid Slack user id');
  }
  return {
    type: 'modal',
    callback_id: MODEL_MODAL_CALLBACK_ID,
    private_metadata: JSON.stringify({ v: 1, userId }),
    title: plainText('Choose model'),
    close: plainText('Close'),
    blocks: [
      {
        type: 'section',
        text: { type: 'mrkdwn', text: truncateText(message, SLACK_SECTION_MAX_CHARS) },
      },
    ],
  };
}

export function buildModelLoadingModal(userId: string): CommandModalView {
  if (!SLACK_USER_ID_PATTERN.test(userId)) {
    throw new Error('Invalid Slack user id');
  }
  return {
    type: 'modal',
    callback_id: MODEL_MODAL_CALLBACK_ID,
    private_metadata: JSON.stringify({ v: 1, userId }),
    title: plainText('Choose model'),
    close: plainText('Cancel'),
    blocks: [
      {
        type: 'section',
        text: { type: 'mrkdwn', text: 'Loading available models…' },
      },
    ],
  };
}

export function buildModelModal(input: {
  userId: string;
  current?: string;
  models?: readonly ModelChoice[];
}): CommandModalView {
  if (!SLACK_USER_ID_PATTERN.test(input.userId)) {
    throw new Error('Invalid Slack user id');
  }
  const options = buildModelSelectOptions(input.current, input.models);
  const initial = options.find(
    (candidate) =>
      candidate.value === (input.current && isValidModelName(input.current)
        ? input.current
        : DEFAULT_PREFERENCE_VALUE),
  );
  return {
    type: 'modal',
    callback_id: MODEL_MODAL_CALLBACK_ID,
    private_metadata: JSON.stringify({ v: 1, userId: input.userId }),
    title: plainText('Choose model'),
    submit: plainText('Save'),
    close: plainText('Cancel'),
    blocks: [
      {
        type: 'input',
        block_id: MODEL_SELECT_BLOCK_ID,
        label: plainText('Model'),
        element: {
          type: 'static_select',
          action_id: MODEL_SELECT_ACTION_ID,
          placeholder: plainText('Select a model'),
          options,
          ...(initial ? { initial_option: initial } : {}),
        },
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Preferences helpers
// ---------------------------------------------------------------------------

export async function readUserPreferences(
  prefs: PreferencesStore,
  userId: string,
): Promise<UserPreferences> {
  const stored = await prefs.get(userId);
  if (!stored || typeof stored !== 'object') return {};
  const sanitized: UserPreferences = {};
  if (isValidModelName(stored.model)) sanitized.model = stored.model;
  if (
    typeof stored.effort === 'string' &&
    (EFFORTS as readonly string[]).includes(stored.effort)
  ) {
    sanitized.effort = stored.effort as Effort;
  }
  return sanitized;
}

export async function updateUserPreferences(
  prefs: PreferencesStore,
  userId: string,
  update: { model?: string | null; effort?: Effort | null },
): Promise<UserPreferences> {
  const current = await readUserPreferences(prefs, userId);
  const next: UserPreferences = {};
  const model = update.model === undefined ? current.model : update.model;
  if (model !== null && isValidModelName(model)) next.model = model;
  const effort = update.effort === undefined ? current.effort : update.effort;
  if (typeof effort === 'string' && (EFFORTS as readonly string[]).includes(effort)) {
    next.effort = effort as Effort;
  }
  // Replace the stored record so clearing a field works with replace-style
  // stores; merge-style stores keep the other field because we supply it too.
  await prefs.set(userId, next);
  return next;
}

// ---------------------------------------------------------------------------
// Shared formatting helpers
// ---------------------------------------------------------------------------

export function describeScheduleKind(schedule: Schedule): string {
  switch (schedule.kind) {
    case 'once':
      return `once at ${new Date(schedule.runAt).toISOString()}`;
    case 'daily': {
      const hh = String(schedule.hour).padStart(2, '0');
      const mm = String(schedule.minute).padStart(2, '0');
      return `daily at ${hh}:${mm}`;
    }
    case 'weekly': {
      const hh = String(schedule.hour).padStart(2, '0');
      const mm = String(schedule.minute).padStart(2, '0');
      return `weekly on ${schedule.daysOfWeek.join(',')} at ${hh}:${mm}`;
    }
    case 'interval':
      return `every ${schedule.intervalMinutes} min`;
  }
}

function formatScheduleLine(schedule: Schedule): string {
  const next =
    schedule.nextRunAt === null ? 'none' : new Date(schedule.nextRunAt).toISOString();
  const prompt = escapeUserText(schedule.prompt.replace(/\s+/g, ' '), 160);
  return `• \`${escapeMrkdwn(schedule.id)}\` — ${escapeMrkdwn(describeScheduleKind(schedule))} (${escapeMrkdwn(schedule.timeZone)}); next: ${next}; prompt: ${prompt}`;
}

function formatMemoryNoteLine(note: MemoryNote, scopeLabel: string): string {
  const text = escapeUserText(note.text.replace(/\s+/g, ' '), 500);
  return `• \`${escapeMrkdwn(note.id)}\` ${scopeLabel}: ${text}`;
}

function adjustedBudgetStatus(
  status: BudgetStatus,
  override: number | null | undefined,
): BudgetStatus {
  if (override === undefined) return status;
  const personal = status.personal;
  const used = personal.spentUsd + personal.reservedUsd;
  const nextPersonal: BudgetScopeStatus = {
    ...personal,
    limitUsd: override,
    remainingUsd: override === null ? null : override - used,
    percentUsed:
      override === null || override <= 0 ? null : (used / override) * 100,
  };
  return { ...status, personal: nextPersonal };
}

// ---------------------------------------------------------------------------
// Login / model modal submissions
// ---------------------------------------------------------------------------

export type SlackViewStateValue = {
  type?: string;
  value?: string | number | null;
  selected_option?: { value?: string | null } | null;
};

export type SlackViewSubmissionBody = {
  type?: string;
  user?: { id?: string; team_id?: string };
  team?: { id?: string };
  view?: {
    id?: string;
    callback_id?: string;
    private_metadata?: string;
    state?: {
      values?: Record<
        string,
        Record<string, SlackViewStateValue | undefined> | undefined
      >;
    };
  };
};

export type ViewResponse =
  | { response_action: 'clear' }
  | { response_action: 'errors'; errors: Record<string, string> };

export type ViewSubmissionOutcome = {
  ok: boolean;
  callbackId: string;
  userId?: string;
  response: ViewResponse;
  reason?: string;
  reply?: CommandReply;
};

export type SlashModalLoadResult =
  | { ok: true; view: CommandModalView }
  | { ok: false; message: string };

export type SlashCommandPlan =
  | { kind: 'reply'; reply: CommandReply }
  | { kind: 'modal'; view: CommandModalView }
  | {
      kind: 'deferred_reply';
      run: () => Promise<CommandReply>;
    }
  | {
      kind: 'deferred_modal';
      loadingView: CommandModalView;
      load: () => Promise<SlashModalLoadResult>;
    };

export type ViewSubmissionPlan =
  | { kind: 'respond'; outcome: ViewSubmissionOutcome }
  | {
      kind: 'ack';
      callbackId: string;
      userId: string;
      response: ViewResponse;
      complete: () => Promise<CommandReply>;
    };

function chatGptLoginErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  return typeof error.code === 'string' ? error.code : undefined;
}

export function describeChatGptLoginError(error: unknown): string {
  switch (chatGptLoginErrorCode(error)) {
    case 'not_allowed':
      return 'ChatGPT login is not enabled for your Slack account. Use `/chatgpt-login` to connect an OpenAI API key instead.';
    case 'missing':
      return 'No ChatGPT sign-in attempt is pending. Start `/chatgpt-login` again.';
    case 'reauth':
      return 'Your ChatGPT login must be renewed. Use `/chatgpt-logout`, then start `/chatgpt-login` again.';
    case 'plan_not_granted':
      return 'ChatGPT plan usage was not granted for that account. Approve it when signing in, or connect an OpenAI API key with `/chatgpt-login`.';
    case 'invalid_callback':
      return 'That callback address was not valid. Start `/chatgpt-login` again and paste the full address from the page that failed to load.';
    case 'expired':
      return 'That ChatGPT sign-in attempt expired. Start `/chatgpt-login` again.';
    case 'unavailable':
      return 'ChatGPT sign-in is unavailable right now. Please try again, or connect an OpenAI API key with `/chatgpt-login`.';
    default:
      return 'Could not connect your ChatGPT account. Start `/chatgpt-login` again or use an OpenAI API key.';
  }
}

export function parseMetadataUserId(privateMetadata: string | undefined): string | null {
  if (!privateMetadata) return null;
  try {
    const parsed: unknown = JSON.parse(privateMetadata);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (record.v !== 1 || typeof record.userId !== 'string') return null;
    if (!SLACK_USER_ID_PATTERN.test(record.userId)) return null;
    return record.userId;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

export type CommandHandler = {
  handleMessage(input: {
    text?: string | null;
    ctx: CommandContext;
  }): Promise<CommandOutcome>;
  prepareSlash(input: {
    command: string;
    text?: string | null;
    ctx: CommandContext;
  }): SlashCommandPlan;
  prepareViewSubmission(body: SlackViewSubmissionBody): ViewSubmissionPlan;
};

function genericReply(): CommandOutcome {
  return replyOutcome('Something went wrong while handling that command. Please try again.');
}

async function runModelList(
  deps: CommandDependencies,
  userId: string,
): Promise<readonly ModelChoice[]> {
  if (!deps.listModels) return [];
  try {
    const models = await deps.listModels(userId);
    return Array.isArray(models) ? models : [];
  } catch {
    return [];
  }
}

function helpText(): string {
  return [
    '*ChatGPT commands*',
    '• `!help` — show this help',
    '• `!model` / `!model <name>` — show or set your model (`default` clears it)',
    '• `!effort` / `!effort <low|medium|high|xhigh>` — show or set your effort (`default` clears it)',
    '• `!stats` — show usage statistics',
    '• `!budget` — show your monthly budget',
    '• `!budget <usd>` / `!budget off` — set or disable your personal monthly budget',
    '• `!memory` — show your saved notes in this conversation',
    '• `!tasks` — show your scheduled tasks',
    '• `!configure` — show this channel\'s settings',
    '• `!mute` / `!unmute` — mute or unmute the current thread',
    '• `!connectors` — manage your remote MCP connectors',
    '• `!skills` — list available skills',
    '• `!knowledge list|add <name> <text>|remove <name>` — manage channel reference files',
    '• `!research <question>` — start a research run',
    '• `!status` — show your connection, preferences, usage and counts',
    '• `!restart` — reset the saved session in this thread',
    '• `!fork <prompt>` — answer in a branched conversation from this thread',
    '• `--model <name> <message>` — use a model for one message only',
    '',
    '*Slash commands*',
    '• `/chatgpt-login` — connect ChatGPT plan usage or an OpenAI API key using a private form',
    '• `/chatgpt-logout` — disconnect your ChatGPT login or API key',
    '• `/chatgpt-reset` — reset this conversation session',
    '• `/chatgpt-model` — choose your default model',
  ].join('\n');
}

export function createCommandHandler(deps: CommandDependencies): CommandHandler {
  const startRun = async (input: CommandRunInput): Promise<CommandOutcome> => {
    try {
      const outcome = await deps.runService.start(input);
      if (outcome && typeof outcome === 'object') {
        const record = outcome as Record<string, unknown>;
        if (
          record.delivered === false &&
          typeof record.message === 'string' &&
          record.message.trim().length > 0
        ) {
          return replyOutcome(truncateText(redactSecrets(record.message), 2900));
        }
      }
      return { kind: 'noop' };
    } catch {
      return replyOutcome('Could not start the run. Please try again.');
    }
  };

  const handlePrompt = async (
    parsed: { prompt: string; model?: string },
    ctx: CommandContext,
    extra: Partial<CommandRunInput> = {},
  ): Promise<CommandOutcome> => {
    const input: CommandRunInput = {
      teamId: ctx.teamId,
      userId: ctx.userId,
      channelId: ctx.channelId,
      threadTs: ctx.threadTs,
      messageTs: ctx.messageTs,
      isDm: ctx.isDm,
      prompt: parsed.prompt,
      ...extra,
      ...(parsed.model ? { model: parsed.model } : {}),
    };
    return startRun(input);
  };

  const handleKnowledge = async (
    args: string,
    ctx: CommandContext,
  ): Promise<CommandOutcome> => {
    const match = /^([A-Za-z]+)(?:[ \t]+([\s\S]*))?$/.exec(args);
    if (!match || !['list', 'add', 'remove'].includes(match[1]!.toLowerCase())) {
      return replyOutcome(
        'Use `!knowledge list`, `!knowledge add <name> <text>`, or `!knowledge remove <name>` in this channel.',
      );
    }
    const sub = match[1]!.toLowerCase();
    const rest = (match[2] ?? '').trim();
    if (sub === 'list') {
      if (rest.length > 0) {
        return replyOutcome('Use `!knowledge list` with no arguments.');
      }
      let files;
      try {
        files = await deps.knowledge.list(ctx.channelId, ctx.userId);
      } catch (error) {
        return replyOutcome(
          error instanceof KnowledgeError
            ? error.message
            : 'Could not list reference files for this channel.',
        );
      }
      if (files.length === 0) {
        return replyOutcome('No reference files are stored for this channel.');
      }
      const lines = files.map((file) => {
        const uploaded = new Date(file.uploadedAt).toISOString();
        return `• \`${escapeMrkdwn(file.name)}\` — ${file.size} bytes, uploaded by ${escapeMrkdwn(file.uploadedBy)} at ${uploaded}`;
      });
      return { kind: 'reply', reply: buildListReply('*Knowledge files in this channel*', lines, '') };
    }
    if (sub === 'add') {
      const addMatch = /^(\S+)(?:[ \t]+([\s\S]+))?$/.exec(rest);
      if (!addMatch) {
        return replyOutcome('Use `!knowledge add <name> <text>`.');
      }
      const name = addMatch[1]!;
      const content = (addMatch[2] ?? '').trim();
      if (content.length === 0) {
        return replyOutcome('Add the reference file text after the file name: `!knowledge add <name> <text>`.');
      }
      try {
        await deps.knowledge.add(ctx.channelId, ctx.userId, { name, content });
      } catch (error) {
        return replyOutcome(
          error instanceof KnowledgeError
            ? error.message
            : 'Could not add that reference file.',
        );
      }
      return replyOutcome(`Added reference file \`${escapeMrkdwn(name)}\` to this channel.`);
    }
    if (sub === 'remove') {
      if (rest.length === 0 || /\s/.test(rest)) {
        return replyOutcome('Use `!knowledge remove <name>`.');
      }
      try {
        await deps.knowledge.remove(ctx.channelId, ctx.userId, rest);
      } catch (error) {
        return replyOutcome(
          error instanceof KnowledgeError
            ? error.message
            : 'Could not remove that reference file.',
        );
      }
      return replyOutcome(`Removed reference file \`${escapeMrkdwn(rest)}\` from this channel.`);
    }
    return replyOutcome(
      'Use `!knowledge list`, `!knowledge add <name> <text>`, or `!knowledge remove <name>` in this channel.',
    );
  };

  const handleModelCommand = async (
    args: string,
    userId: string,
  ): Promise<CommandOutcome> => {
    if (args.length === 0) {
      let current: UserPreferences;
      try {
        current = await readUserPreferences(deps.prefs, userId);
      } catch {
        return replyOutcome('Could not read your preferences right now.');
      }
      return replyOutcome(
        `*Model:* ${current.model ? `\`${escapeMrkdwn(current.model)}\`` : 'workspace default'}\nUse \`!model <name>\` or \`/chatgpt-model\` to change it.`,
      );
    }
    if (/\s/.test(args)) {
      return replyOutcome('Use `!model <name>` with a single model name.');
    }
    if (args.toLowerCase() === 'default') {
      try {
        await updateUserPreferences(deps.prefs, userId, { model: null });
      } catch {
        return replyOutcome('Could not update your model preference right now.');
      }
      return replyOutcome('*Model* reset to the workspace default.');
    }
    if (!isValidModelName(args)) {
      return replyOutcome('That model name is not valid. Use `!model <name>` with a model id.');
    }
    try {
      await updateUserPreferences(deps.prefs, userId, { model: args });
    } catch {
      return replyOutcome('Could not update your model preference right now.');
    }
    return replyOutcome(`*Model* set to \`${escapeMrkdwn(args)}\`.`);
  };

  const handleEffortCommand = async (
    args: string,
    userId: string,
  ): Promise<CommandOutcome> => {
    if (args.length === 0) {
      let current: UserPreferences;
      try {
        current = await readUserPreferences(deps.prefs, userId);
      } catch {
        return replyOutcome('Could not read your preferences right now.');
      }
      return replyOutcome(
        `*Effort:* ${current.effort ?? 'workspace default'}\nUse \`!effort <low|medium|high|xhigh>\` to change it.`,
      );
    }
    if (/\s/.test(args)) {
      return replyOutcome('Use `!effort <low|medium|high|xhigh>`.');
    }
    if (args.toLowerCase() === 'default') {
      try {
        await updateUserPreferences(deps.prefs, userId, { effort: null });
      } catch {
        return replyOutcome('Could not update your effort preference right now.');
      }
      return replyOutcome('*Effort* reset to the workspace default.');
    }
    if (!(EFFORTS as readonly string[]).includes(args)) {
      return replyOutcome('Effort must be one of: low, medium, high, xhigh (or `default`).');
    }
    try {
      await updateUserPreferences(deps.prefs, userId, { effort: args as Effort });
    } catch {
      return replyOutcome('Could not update your effort preference right now.');
    }
    return replyOutcome(`*Effort* set to ${args}.`);
  };

  const handleBudgetCommand = async (
    args: string,
    ctx: CommandContext,
  ): Promise<CommandOutcome> => {
    if (args.length === 0) {
      let override: number | null | undefined;
      let status: BudgetStatus;
      try {
        override = deps.budgetOverrides.get(ctx.userId);
        status = deps.usage.getBudgetStatus({
          userId: ctx.userId,
          channelId: ctx.channelId,
        });
      } catch {
        return replyOutcome('Could not read the budget status right now.');
      }
      return replyOutcome(
        formatBudget(adjustedBudgetStatus(status, override)),
      );
    }
    if (args.toLowerCase() === 'off') {
      try {
        await deps.budgetOverrides.set(ctx.userId, null);
      } catch {
        return replyOutcome('Could not update your personal budget right now.');
      }
      return replyOutcome('Personal monthly budget disabled for your account.');
    }
    const match = /^\$?(\d{1,7}(?:\.\d{1,2})?)$/.exec(args);
    if (!match) {
      return replyOutcome('Use `!budget <usd>` (for example `!budget 25` or `!budget $12.50`) or `!budget off`.');
    }
    const limitUsd = Number(match[1]);
    if (!Number.isFinite(limitUsd) || limitUsd < 0 || limitUsd > MAX_PERSONAL_BUDGET_USD) {
      return replyOutcome(
        `Budget must be between $0 and $${MAX_PERSONAL_BUDGET_USD} USD per month.`,
      );
    }
    try {
      await deps.budgetOverrides.set(ctx.userId, limitUsd);
    } catch {
      return replyOutcome('Could not update your personal budget right now.');
    }
    return replyOutcome(
      `Personal monthly budget set to $${limitUsd.toFixed(2)} USD.`,
    );
  };

  const handleMemoryCommand = async (ctx: CommandContext): Promise<CommandOutcome> => {
    let notes: { personal: MemoryNote[]; channel: MemoryNote[] };
    try {
      notes = deps.memory.notesFor({
        teamId: ctx.teamId,
        userId: ctx.userId,
        channelId: ctx.channelId,
        isDm: ctx.isDm,
      });
    } catch {
      return replyOutcome('Could not read saved notes right now.');
    }
    const lines: string[] = [];
    for (const note of notes.personal) {
      lines.push(formatMemoryNoteLine(note, '_personal_'));
    }
    if (!ctx.isDm) {
      for (const note of notes.channel) {
        lines.push(formatMemoryNoteLine(note, `_channel, author ${escapeMrkdwn(note.userId)}_`));
      }
    }
    return {
      kind: 'reply',
      reply: buildListReply(
        '*Saved notes*',
        lines,
        'No saved notes are visible in this conversation.',
      ),
    };
  };

  const handleTasksCommand = async (ctx: CommandContext): Promise<CommandOutcome> => {
    let schedules: Schedule[];
    try {
      schedules = deps.schedules.listForUser(ctx.teamId, ctx.userId);
    } catch {
      return replyOutcome('Could not read your scheduled tasks right now.');
    }
    const lines = schedules.map(formatScheduleLine);
    return {
      kind: 'reply',
      reply: buildListReply(
        '*Your scheduled tasks*',
        lines,
        'You have no scheduled tasks.',
      ),
    };
  };

  const runConfigureCommand = async (ctx: CommandContext): Promise<CommandOutcome> => {
    try {
      const result = await handleConfigureCommand(deps.configure, {
        channelId: ctx.channelId,
        userId: ctx.userId,
        teamId: ctx.teamId,
      });
      const message: SlackMessage = result.message;
      return replyOutcome(message.text, message.blocks as CommandBlock[]);
    } catch {
      return genericReply();
    }
  };

  const handleMuteCommand = async (
    name: 'mute' | 'unmute',
    ctx: CommandContext,
  ): Promise<CommandOutcome> => {
    let result;
    try {
      result = deps.participation.handleMuteCommand({
        channelId: ctx.channelId,
        ...(ctx.threadTs ? { threadTs: ctx.threadTs } : {}),
        messageTs: ctx.messageTs,
        text: `!${name}`,
      });
    } catch {
      return replyOutcome('Could not change the mute setting for this thread.');
    }
    if (!result) {
      return replyOutcome('Could not identify a thread to update.');
    }
    return replyOutcome(
      name === 'mute'
        ? 'Muted this thread. Use `!unmute` to resume replies here.'
        : 'Unmuted this thread.',
    );
  };

  const handleConnectorsCommand = async (ctx: CommandContext): Promise<CommandOutcome> => {
    let summaries;
    try {
      summaries = await deps.connectors.list(ctx.userId);
    } catch {
      return replyOutcome('Could not load your connectors right now.');
    }
    const card = buildConnectorsCard(summaries);
    return replyOutcome(card.text, card.blocks as unknown as CommandBlock[]);
  };

  const handleSkillsCommand = async (ctx: CommandContext): Promise<CommandOutcome> => {
    let inspection: SkillInspection;
    try {
      inspection = await deps.skills.inspect(ctx.userId);
    } catch {
      return replyOutcome('Could not list skills right now.');
    }
    let text = formatSkillList(inspection.skills);
    if (inspection.skipped.length > 0) {
      const label =
        inspection.skipped.length === 1 ? '1 invalid skill entry was' : `${inspection.skipped.length} invalid skill entries were`;
      const suffix = `\n_${label} skipped._`;
      text = truncateText(`${text}${suffix}`, SLACK_SECTION_MAX_CHARS);
    }
    return replyOutcome(text);
  };

  const handleStatusCommand = async (ctx: CommandContext): Promise<CommandOutcome> => {
    let connected = false;
    let label = 'Unavailable';
    try {
      const status = deps.modelAccess.status(ctx.userId);
      connected = status.connected === true;
      label = typeof status.label === 'string' ? status.label : '';
    } catch {
      // Keep fail-closed disconnected state.
    }
    let prefs: UserPreferences = {};
    try {
      prefs = await readUserPreferences(deps.prefs, ctx.userId);
    } catch {
      // Show defaults if preferences are temporarily unavailable.
    }
    let budgetText = 'unavailable';
    try {
      const override = deps.budgetOverrides.get(ctx.userId);
      budgetText = formatBudget(
        adjustedBudgetStatus(
          deps.usage.getBudgetStatus({ userId: ctx.userId, channelId: ctx.channelId }),
          override,
        ),
      );
    } catch {
      budgetText = 'unavailable';
    }
    let taskCount = 'unavailable';
    try {
      taskCount = String(deps.schedules.listForUser(ctx.teamId, ctx.userId).length);
    } catch {
      // Leave unavailable.
    }
    let connectorCount = 'unavailable';
    try {
      connectorCount = String((await deps.connectors.list(ctx.userId)).length);
    } catch {
      // Leave unavailable.
    }
    const safeLabel = label ? ` (${escapeUserText(label, 120)})` : '';
    const lines = [
      '*ChatGPT status*',
      `• Account: ${connected ? `connected${safeLabel}` : 'not connected — use `/chatgpt-login`'}`,
      `• Model: ${prefs.model ? `\`${escapeMrkdwn(prefs.model)}\`` : 'workspace default'}`,
      `• Effort: ${prefs.effort ?? 'workspace default'}`,
      `• Scheduled tasks: ${taskCount}`,
      `• Connectors: ${connectorCount}`,
      '',
      budgetText,
    ];
    return replyOutcome(lines.join('\n'), [sectionBlock(lines.join('\n'))]);
  };

  const handleRestart = async (ctx: CommandContext): Promise<CommandOutcome> => {
    const threadTs = ctx.threadTs || ctx.messageTs;
    if (!threadTs) {
      return replyOutcome('Could not identify the conversation to reset.');
    }
    try {
      await deps.runService.resetThread({
        userId: ctx.userId,
        channelId: ctx.channelId,
        threadTs,
      });
    } catch {
      return replyOutcome('Could not reset the conversation session right now.');
    }
    return replyOutcome(
      'Conversation reset for this thread. Your next message starts a fresh session.',
    );
  };

  const handleFork = async (
    args: string,
    ctx: CommandContext,
  ): Promise<CommandOutcome> => {
    const prompt = args.trim();
    if (prompt.length === 0) {
      return replyOutcome('Use `!fork <prompt>` to branch from this conversation.');
    }
    const threadTs = ctx.threadTs || ctx.messageTs;
    if (!threadTs) {
      return replyOutcome('Could not identify the conversation to fork.');
    }
    return handlePrompt(
      { prompt },
      ctx,
      { fork: { fromThreadTs: threadTs } },
    );
  };

  const handleResearch = async (
    args: string,
    ctx: CommandContext,
  ): Promise<CommandOutcome> => {
    const question = args.trim();
    if (question.length === 0) {
      return replyOutcome('Use `!research <question>` to start a research run.');
    }
    if (question.length > 2000) {
      return replyOutcome('That research question is too long (max 2000 characters).');
    }
    return handlePrompt({ prompt: question }, ctx, { research: true });
  };

  const handleCommand = async (
    command: MessageCommandName,
    args: string,
    ctx: CommandContext,
  ): Promise<CommandOutcome> => {
    switch (command) {
      case 'help':
        return replyOutcome(helpText(), [sectionBlock(helpText())]);
      case 'model':
        return handleModelCommand(args, ctx.userId);
      case 'effort':
        return handleEffortCommand(args, ctx.userId);
      case 'stats': {
        let stats;
        try {
          stats = deps.usage.getStats(ctx.userId);
        } catch {
          return replyOutcome('Could not load usage statistics right now.');
        }
        const text = formatStats(stats);
        return replyOutcome(text, [sectionBlock(text)]);
      }
      case 'budget':
        return handleBudgetCommand(args, ctx);
      case 'memory':
        if (args.length > 0) return replyOutcome('Use `!memory` with no arguments.');
        return handleMemoryCommand(ctx);
      case 'tasks':
        if (args.length > 0) return replyOutcome('Use `!tasks` with no arguments.');
        return handleTasksCommand(ctx);
      case 'configure':
        if (args.length > 0) return replyOutcome('Use `!configure` with no arguments.');
        return runConfigureCommand(ctx);
      case 'mute':
        return handleMuteCommand('mute', ctx);
      case 'unmute':
        return handleMuteCommand('unmute', ctx);
      case 'connectors':
        if (args.length > 0) return replyOutcome('Use `!connectors` with no arguments.');
        return handleConnectorsCommand(ctx);
      case 'skills':
        if (args.length > 0) return replyOutcome('Use `!skills` with no arguments.');
        return handleSkillsCommand(ctx);
      case 'knowledge':
        return handleKnowledge(args, ctx);
      case 'research':
        return handleResearch(args, ctx);
      case 'status':
        if (args.length > 0) return replyOutcome('Use `!status` with no arguments.');
        return handleStatusCommand(ctx);
      case 'restart':
        if (args.length > 0) return replyOutcome('Use `!restart` with no arguments.');
        return handleRestart(ctx);
      case 'fork':
        return handleFork(args, ctx);
    }
  };

  const handleMessage = async (input: {
    text?: string | null;
    ctx: CommandContext;
  }): Promise<CommandOutcome> => {
    const parsed = parseMessageCommand(input.text, {
      ...(deps.botUserId ? { botUserId: deps.botUserId } : {}),
    });
    try {
      switch (parsed.kind) {
        case 'empty':
          return { kind: 'noop' };
        case 'secret_pasted':
          return replyOutcome(
            'For your security, API keys and other secrets are not accepted in messages. Use `/chatgpt-login` to connect your account in a private form.',
          );
        case 'unknown_command':
          return replyOutcome('Unknown command. Use `!help` to see available commands.');
        case 'error':
          return replyOutcome(parsed.message);
        case 'prompt':
          return await handlePrompt(parsed, input.ctx);
        case 'command':
          return await handleCommand(parsed.command, parsed.args, input.ctx);
      }
    } catch {
      return genericReply();
    }
  };

  const prepareSlash = (input: {
    command: string;
    text?: string | null;
    ctx: CommandContext;
  }): SlashCommandPlan => {
    const command = parseSlashCommand(input.command);
    if (!command) return { kind: 'reply', reply: makeReply('Unsupported command.') };
    if (!SLACK_USER_ID_PATTERN.test(input.ctx.userId)) {
      return {
        kind: 'reply',
        reply: makeReply('Your Slack account could not be verified.'),
      };
    }
    const text = (input.text ?? '').trim();
    const userId = input.ctx.userId;

    if (command === 'chatgpt-login') {
      if (text.length > 0) {
        return {
          kind: 'reply',
          reply: makeReply(
            'Use `/chatgpt-login` with no arguments to open the private sign-in form.',
          ),
        };
      }
      if (!input.ctx.triggerId) {
        return { kind: 'reply', reply: makeReply('This form could not be opened.') };
      }
      const chatGptAllowed =
        deps.chatGptAuth !== undefined &&
        deps.chatGptLoginAllowed?.(userId) === true;
      return {
        kind: 'modal',
        view: sanitizeModalView(buildLoginModal(userId, { chatGptAllowed })),
      };
    }

    if (command === 'chatgpt-logout') {
      if (text.length > 0) {
        return {
          kind: 'reply',
          reply: makeReply('Use `/chatgpt-logout` with no arguments.'),
        };
      }
      return {
        kind: 'deferred_reply',
        run: async () => {
          try {
            deps.chatGptAuth?.cancel(userId);
          } catch {
            // Discarding a pending attempt is best-effort.
          }
          let hadConnected = false;
          try {
            hadConnected = deps.modelAccess.status(userId).connected === true;
          } catch {
            hadConnected = false;
          }
          let apiRemoved = false;
          let apiFailed = false;
          try {
            apiRemoved = await deps.credentials.remove(userId);
          } catch {
            apiFailed = true;
          }
          let chatGptFailed = false;
          let chatGptErrorCode: string | undefined;
          if (deps.chatGptAuth) {
            try {
              await deps.chatGptAuth.remove(userId);
            } catch (error) {
              chatGptFailed = true;
              chatGptErrorCode = chatGptLoginErrorCode(error);
            }
          }
          if (apiFailed || chatGptFailed) {
            if (chatGptFailed && chatGptErrorCode === 'unavailable') {
              return makeReply(
                'Removed your login from this bot, but remote sign-out could not be confirmed. You can disconnect the app in ChatGPT settings.',
              );
            }
            return makeReply('Could not disconnect your account right now.');
          }
          const removed =
            apiRemoved || (deps.chatGptAuth !== undefined && hadConnected);
          return makeReply(
            removed
              ? 'Disconnected your account for this Slack user.'
              : 'No connected account was found for this Slack user.',
          );
        },
      };
    }

    if (command === 'chatgpt-reset') {
      if (text.length > 0) {
        return {
          kind: 'reply',
          reply: makeReply('Use `/chatgpt-reset` with no arguments.'),
        };
      }
      return {
        kind: 'deferred_reply',
        run: async () => {
          try {
            if (!input.ctx.threadTs && deps.runService.resetUser) {
              await deps.runService.resetUser(userId);
            } else {
              await deps.runService.resetThread({
                userId,
                channelId: input.ctx.channelId,
                threadTs: input.ctx.threadTs || '',
              });
            }
          } catch {
            return makeReply('Could not reset the conversation session right now.');
          }
          return makeReply('Conversation session reset.');
        },
      };
    }

    if (text.length > 0) {
      return { kind: 'reply', reply: makeReply('Use `/chatgpt-model` with no arguments.') };
    }
    if (!input.ctx.triggerId) {
      return {
        kind: 'deferred_reply',
        run: async () => {
          let prefs: UserPreferences = {};
          try {
            prefs = await readUserPreferences(deps.prefs, userId);
          } catch {
            return makeReply('Could not read your preferences right now.');
          }
          return makeReply(
            `*Model:* ${prefs.model ? `\`${escapeMrkdwn(prefs.model)}\`` : 'workspace default'}\nUse \`!model <name>\` to change it.`,
          );
        },
      };
    }
    const loadingView = sanitizeModalView(buildModelLoadingModal(userId));
    return {
      kind: 'deferred_modal',
      loadingView,
      load: async () => {
        let prefs: UserPreferences = {};
        try {
          prefs = await readUserPreferences(deps.prefs, userId);
        } catch {
          return { ok: false, message: 'Could not read your preferences right now.' };
        }
        const models = await runModelList(deps, userId);
        return {
          ok: true,
          view: sanitizeModalView(
            buildModelModal({
              userId,
              ...(prefs.model ? { current: prefs.model } : {}),
              models,
            }),
          ),
        };
      },
    };
  };

  const prepareViewSubmission = (body: SlackViewSubmissionBody): ViewSubmissionPlan => {
    const callbackId = body.view?.callback_id ?? '';
    const actorId = body.user?.id;
    if (!actorId || !SLACK_USER_ID_PATTERN.test(actorId)) {
      return {
        kind: 'respond',
        outcome: {
          ok: false,
          callbackId,
          response: { response_action: 'clear' },
          reason: 'unverified_user',
        },
      };
    }
    if (
      callbackId !== LOGIN_MODAL_CALLBACK_ID &&
      callbackId !== CHATGPT_LOGIN_MODAL_CALLBACK_ID &&
      callbackId !== MODEL_MODAL_CALLBACK_ID
    ) {
      return {
        kind: 'respond',
        outcome: {
          ok: false,
          callbackId,
          userId: actorId,
          response: { response_action: 'clear' },
          reason: 'unknown_callback',
        },
      };
    }
    const metadataUserId = parseMetadataUserId(body.view?.private_metadata);
    if (!metadataUserId || metadataUserId !== actorId) {
      return {
        kind: 'respond',
        outcome: {
          ok: false,
          callbackId,
          userId: actorId,
          response: { response_action: 'clear' },
          reason: 'ownership',
        },
      };
    }

    const values = body.view?.state?.values;
    if (callbackId === LOGIN_MODAL_CALLBACK_ID) {
      const rawKey = values?.[LOGIN_API_KEY_BLOCK_ID]?.[LOGIN_API_KEY_ACTION_ID]?.value;
      const apiKey = typeof rawKey === 'string' ? rawKey.trim() : '';
      if (!isValidOpenAiApiKey(apiKey)) {
        return {
          kind: 'respond',
          outcome: {
            ok: false,
            callbackId,
            userId: actorId,
            response: {
              response_action: 'errors',
              errors: {
                [LOGIN_API_KEY_BLOCK_ID]:
                  'Enter a valid OpenAI API key (it starts with sk-).',
              },
            },
            reason: 'invalid_key',
          },
        };
      }
      return {
        kind: 'ack',
        callbackId,
        userId: actorId,
        response: { response_action: 'clear' },
        complete: async () => {
          try {
            await deps.credentials.save(actorId, apiKey);
          } catch {
            return makeReply('Could not connect that API key. Please check it and try again.');
          }
          if (deps.chatGptAuth) {
            try {
              await deps.chatGptAuth.remove(actorId);
            } catch {
              // Saving the API key still replaces the login used by runs.
            }
          }
          let label = '';
          try {
            const status = deps.modelAccess.status(actorId);
            if (status.connected === true && typeof status.label === 'string') {
              label = status.label;
            }
          } catch {
            // Connection succeeded even if the status lookup failed.
          }
          const safeLabel = label ? ` (${escapeUserText(label, 120)})` : '';
          return makeReply(`Connected your OpenAI account${safeLabel}.`);
        },
      };
    }

    if (callbackId === CHATGPT_LOGIN_MODAL_CALLBACK_ID) {
      const rawCallback =
        values?.[CHATGPT_LOGIN_CALLBACK_BLOCK_ID]?.[CHATGPT_LOGIN_CALLBACK_ACTION_ID]?.value;
      const callbackUrl = typeof rawCallback === 'string' ? rawCallback.trim() : '';
      if (callbackUrl.length === 0) {
        return {
          kind: 'respond',
          outcome: {
            ok: false,
            callbackId,
            userId: actorId,
            response: {
              response_action: 'errors',
              errors: {
                [CHATGPT_LOGIN_CALLBACK_BLOCK_ID]:
                  'Paste the full callback address from the browser page.',
              },
            },
            reason: 'invalid_callback',
          },
        };
      }
      if (callbackUrl.length > 2000) {
        return {
          kind: 'respond',
          outcome: {
            ok: false,
            callbackId,
            userId: actorId,
            response: {
              response_action: 'errors',
              errors: {
                [CHATGPT_LOGIN_CALLBACK_BLOCK_ID]: 'That address is too long.',
              },
            },
            reason: 'invalid_callback',
          },
        };
      }
      return {
        kind: 'ack',
        callbackId,
        userId: actorId,
        response: { response_action: 'clear' },
        complete: async () => {
          if (!deps.chatGptAuth) {
            return makeReply(
              'ChatGPT login is not available on this bot. Use `/chatgpt-login` to connect an OpenAI API key.',
            );
          }
          let label = '';
          try {
            const result = await deps.chatGptAuth.complete(actorId, callbackUrl);
            label = typeof result.label === 'string' ? result.label : '';
          } catch (error) {
            return makeReply(describeChatGptLoginError(error));
          }
          try {
            await deps.credentials.remove(actorId);
          } catch {
            // The ChatGPT login still replaces the API key for future runs.
          }
          const safeLabel = label ? ` (${escapeUserText(label, 120)})` : '';
          return makeReply(
            `Connected your ChatGPT account${safeLabel}. ChatGPT plan usage is now used for your runs.`,
          );
        },
      };
    }

    const selected =
      values?.[MODEL_SELECT_BLOCK_ID]?.[MODEL_SELECT_ACTION_ID]?.selected_option?.value;
    if (typeof selected !== 'string' || selected.length === 0) {
      return {
        kind: 'respond',
        outcome: {
          ok: false,
          callbackId,
          userId: actorId,
          response: {
            response_action: 'errors',
            errors: { [MODEL_SELECT_BLOCK_ID]: 'Choose a model.' },
          },
          reason: 'invalid_model',
        },
      };
    }
    if (selected !== DEFAULT_PREFERENCE_VALUE && !isValidModelName(selected)) {
      return {
        kind: 'respond',
        outcome: {
          ok: false,
          callbackId,
          userId: actorId,
          response: {
            response_action: 'errors',
            errors: { [MODEL_SELECT_BLOCK_ID]: 'Choose a valid model.' },
          },
          reason: 'invalid_model',
        },
      };
    }
    return {
      kind: 'ack',
      callbackId,
      userId: actorId,
      response: { response_action: 'clear' },
      complete: async () => {
        if (selected === DEFAULT_PREFERENCE_VALUE) {
          try {
            await updateUserPreferences(deps.prefs, actorId, { model: null });
          } catch {
            return makeReply('Could not save your model preference. Please try again.');
          }
          return makeReply('Model reset to the workspace default.');
        }
        try {
          await updateUserPreferences(deps.prefs, actorId, { model: selected });
        } catch {
          return makeReply('Could not save your model preference. Please try again.');
        }
        return makeReply(`Model set to \`${escapeMrkdwn(selected)}\`.`);
      },
    };
  };

  return { handleMessage, prepareSlash, prepareViewSubmission };
}
