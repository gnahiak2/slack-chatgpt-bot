import type { Effort, ToolContext } from './contracts';
import { EFFORTS, type ModelChoice } from './channels';
import {
  CONNECTORS_ADD_ACTION_ID,
  CONNECTORS_ADD_MODAL_CALLBACK_ID,
  CONNECTORS_EDIT_ACTION_ID,
  CONNECTORS_EDIT_MODAL_CALLBACK_ID,
  CONNECTORS_REMOVE_ACTION_ID,
  CONNECTORS_REMOVE_MODAL_CALLBACK_ID,
  CONNECTOR_HEADERS_BLOCK_ID,
  CONNECTOR_NAME_BLOCK_ID,
  CONNECTOR_URL_BLOCK_ID,
  ConnectorFormError,
  buildAddConnectorModal,
  buildEditConnectorModal,
  buildRemoveConnectorModal,
  parseConnectorFormSubmission,
  parseConnectorIdSubmission,
  parseRemoveConnectorSubmission,
  type ConnectorFormSubmission,
  type SlackViewState,
} from './connectorViews';
import { ConnectorError, type ConnectorSummary, type ConnectorService } from './connectors';
import {
  DEFAULT_PREFERENCE_VALUE,
  buildEffortSelectOptions,
  buildModelSelectOptions,
  describeScheduleKind,
  isValidModelName,
  readUserPreferences,
  redactDeep,
  updateUserPreferences,
  type CommandBlock,
  type CommandModalView,
  type CommandModelAccess,
  type PreferencesStore,
  type SlackViewSubmissionBody,
  type ViewResponse,
} from './commands';
import type { MemoryNote, MemoryService } from './memory';
import type { Schedule, ScheduleService } from './schedules';
import { escapeMrkdwn, neutralizeMentions, redactSecrets } from './slack/format';
import type { BudgetStatus, UsageStats, UsageTracker } from './usage';
import { formatBudget, formatStats } from './usage';

// ---------------------------------------------------------------------------
// Constants and data types
// ---------------------------------------------------------------------------

export const HOME_MODEL_ACTION_ID = 'chatgpt_home_model';
export const HOME_EFFORT_ACTION_ID = 'chatgpt_home_effort';
export const HOME_RESET_ACTION_ID = 'chatgpt_home_reset';
export const HOME_TASK_CANCEL_ACTION_ID = 'chatgpt_home_task_cancel';
export const HOME_MEMORY_FORGET_ACTION_ID = 'chatgpt_home_memory_forget';
export const HOME_SLACK_CONNECT_ACTION_ID = 'chatgpt_home_slack_connect';
export const HOME_SLACK_DISCONNECT_ACTION_ID = 'chatgpt_home_slack_disconnect';
export const HOME_SLACK_CONNECT_MODAL_CALLBACK_ID = 'chatgpt_home_slack_connect_modal';
export const HOME_SLACK_DISCONNECT_MODAL_CALLBACK_ID = 'chatgpt_home_slack_disconnect_modal';

const HOME_MAX_BLOCKS = 100;
const SLACK_ACCOUNT_CAPABILITY_TEXT =
  'Connecting lets ChatGPT search your own Slack in your DM with the bot, read public content only in channels, and ask for approval for every write.';
const HOME_SECTION_MAX_CHARS = 3000;
const HOME_MAX_CONNECTORS = 4;
const HOME_MAX_NOTES = 5;
const HOME_MAX_TASKS = 5;
const HOME_MAX_OPTION_TEXT = 75;
const SLACK_USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export type AppHomeSlackAccount = {
  connected: boolean;
  label: string;
};

export type HomeSlackAccount = {
  configured?: boolean;
  status(userId: string): { connected: boolean; label: string };
  connectUrl(input: { userId: string; teamId: string }): string;
  disconnect(userId: string): Promise<void>;
};

export type AppHomeData = {
  userId: string;
  connected: boolean;
  connectionLabel: string;
  model?: string;
  effort?: Effort;
  models?: readonly ModelChoice[];
  connectors: readonly ConnectorSummary[];
  usage?: UsageStats;
  budget?: BudgetStatus;
  personalNotes: readonly MemoryNote[];
  schedules: readonly Schedule[];
  slackAccount?: AppHomeSlackAccount;
};

export type AppHomeView = {
  type: 'home';
  blocks: CommandBlock[];
};

export type HomeDependencies = {
  prefs: PreferencesStore;
  modelAccess: CommandModelAccess;
  connectors: Pick<
    ConnectorService,
    'list' | 'get' | 'addConnector' | 'updateConnector' | 'removeConnector'
  >;
  usage: Pick<UsageTracker, 'getStats'>;
  memory: Pick<MemoryService, 'notesFor' | 'tools'>;
  schedules: Pick<ScheduleService, 'listForUser' | 'tools'>;
  /** Reset every saved conversation session for this user. */
  resetSession: (userId: string) => Promise<void> | void;
  listModels?: (userId: string) => Promise<readonly ModelChoice[]>;
  slackAccount?: HomeSlackAccount;
};

export type HomeActionBody = {
  user?: { id?: string; team_id?: string };
  team?: { id?: string } | null;
  team_id?: string;
  trigger_id?: string;
  actions?: Array<{
    action_id?: string;
    value?: string;
    block_id?: string;
    trigger_id?: string;
    selected_option?: { value?: string | null } | null;
  }>;
};

export type HomeActionResult =
  | {
      ok: true;
      actionId: string;
      userId: string;
      refresh: boolean;
      modal?: CommandModalView;
      message?: string;
    }
  | {
      ok: false;
      actionId: string;
      userId?: string;
      reason: string;
      message: string;
    };

export type HomeViewSubmissionResult = {
  ok: boolean;
  callbackId: string;
  userId?: string;
  response: ViewResponse;
  refresh: boolean;
  message?: string;
};

// ---------------------------------------------------------------------------
// Pure App Home builder
// ---------------------------------------------------------------------------

function homePlainText(text: string, maxLength = HOME_MAX_OPTION_TEXT): {
  type: 'plain_text';
  text: string;
  emoji: false;
} {
  const truncated =
    text.length <= maxLength ? text : `${text.slice(0, Math.max(0, maxLength - 1))}…`;
  return { type: 'plain_text', text: truncated, emoji: false };
}

function homeSafeText(text: string, maxLength: number): string {
  const safe = escapeMrkdwn(neutralizeMentions(text));
  return safe.length <= maxLength ? safe : `${safe.slice(0, Math.max(0, maxLength - 1))}…`;
}

function homeSection(text: string): CommandBlock {
  const clipped =
    text.length <= HOME_SECTION_MAX_CHARS
      ? text
      : `${text.slice(0, HOME_SECTION_MAX_CHARS - 1)}…`;
  return {
    type: 'section',
    text: { type: 'mrkdwn', text: clipped },
  };
}

function homeButton(
  text: string,
  actionId: string,
  value: string | undefined,
  style?: 'primary' | 'danger',
): CommandBlock {
  return {
    type: 'button',
    text: homePlainText(text),
    action_id: actionId,
    ...(value !== undefined ? { value } : {}),
    ...(style ? { style } : {}),
  };
}

function formatTaskLine(schedule: Schedule): string {
  const next =
    schedule.nextRunAt === null ? 'none' : new Date(schedule.nextRunAt).toISOString();
  const prompt = homeSafeText(schedule.prompt.replace(/\s+/g, ' '), 120);
  return `• \`${homeSafeText(schedule.id, 80)}\` — ${homeSafeText(describeScheduleKind(schedule), 120)} (${homeSafeText(schedule.timeZone, 60)}); next: ${next}; prompt: ${prompt}`;
}

function formatNoteLine(note: MemoryNote): string {
  const text = homeSafeText(note.text.replace(/\s+/g, ' '), 300);
  return `• \`${homeSafeText(note.id, 80)}\`: ${text}`;
}

/**
 * Build the App Home tab from an already-loaded data snapshot. Always returns
 * at most 100 blocks with every section under Slack's 3000-character limit,
 * even if the snapshot contains thousands of items.
 */
export function buildAppHome(data: AppHomeData): AppHomeView {
  const blocks: CommandBlock[] = [];
  const connectedLabel =
    data.connectionLabel.length > 0
      ? ` (${homeSafeText(data.connectionLabel, 150)})`
      : '';
  const model =
    data.model !== undefined && isValidModelName(data.model) ? data.model : undefined;
  const effort =
    data.effort !== undefined && (EFFORTS as readonly string[]).includes(data.effort)
      ? data.effort
      : undefined;

  blocks.push({
    type: 'header',
    text: homePlainText('ChatGPT', 150),
  });
  blocks.push(
    homeSection(
      data.connected
        ? `*Connection:* connected${connectedLabel}`
        : '*Connection:* not connected — use `/chatgpt-login` to connect ChatGPT plan usage or an API key.',
    ),
  );
  blocks.push({ type: 'divider' });

  const modelOptions = buildModelSelectOptions(model, data.models);
  const modelInitialValue = model ?? DEFAULT_PREFERENCE_VALUE;
  const modelInitial =
    modelOptions.find((candidate) => candidate.value === modelInitialValue) ??
    modelOptions[0]!;
  blocks.push({
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: `*Model*\n${model ? `\`${homeSafeText(model, 75)}\`` : 'Workspace default'}\nChoose the model used for your runs.`,
    },
    accessory: {
      type: 'static_select',
      action_id: HOME_MODEL_ACTION_ID,
      placeholder: homePlainText('Select a model'),
      options: modelOptions,
      initial_option: modelInitial,
    },
  });

  const effortOptions = buildEffortSelectOptions();
  const effortInitialValue = effort ?? DEFAULT_PREFERENCE_VALUE;
  const effortInitial =
    effortOptions.find((candidate) => candidate.value === effortInitialValue) ??
    effortOptions[0]!;
  blocks.push({
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: `*Effort*\n${effort ?? 'Workspace default'}\nChoose how much reasoning effort new runs use.`,
    },
    accessory: {
      type: 'static_select',
      action_id: HOME_EFFORT_ACTION_ID,
      placeholder: homePlainText('Select effort'),
      options: effortOptions,
      initial_option: effortInitial,
    },
  });

  blocks.push({ type: 'divider' });

  // Connectors: show a bounded number with Edit/Remove controls. Only
  // ConnectorSummary data is rendered, never secret header values.
  blocks.push(homeSection('*Connectors*\nRemote MCP connectors for your account.'));
  if (data.connectors.length === 0) {
    blocks.push(homeSection('No connectors configured yet.'));
  } else {
    const shown = data.connectors.slice(0, HOME_MAX_CONNECTORS);
    for (const connector of shown) {
      const headerCount = Array.isArray(connector.headerNames)
        ? connector.headerNames.length
        : 0;
      const headerLine =
        headerCount > 0
          ? `_${headerCount} stored secret header${headerCount === 1 ? '' : 's'} (hidden)_`
          : '_No secret headers_';
      blocks.push(
        homeSection(
          `*${homeSafeText(connector.name, 120)}*\n${homeSafeText(connector.url, 500)}\n${headerLine}`,
        ),
      );
      blocks.push({
        type: 'actions',
        elements: [
          homeButton('Edit', CONNECTORS_EDIT_ACTION_ID, connector.id),
          homeButton('Remove', CONNECTORS_REMOVE_ACTION_ID, connector.id, 'danger'),
        ],
      });
    }
    if (data.connectors.length > shown.length) {
      blocks.push(
        homeSection(
          `_…and ${data.connectors.length - shown.length} more connector${data.connectors.length - shown.length === 1 ? '' : 's'}. Use \`!connectors\` to manage all._`,
        ),
      );
    }
  }
  blocks.push({
    type: 'actions',
    elements: [homeButton('Add connector', CONNECTORS_ADD_ACTION_ID, undefined, 'primary')],
  });

  blocks.push({ type: 'divider' });

  if (data.slackAccount) {
    const slackStatus = data.slackAccount.connected
      ? `Connected${
          data.slackAccount.label.trim().length > 0
            ? ` (${homeSafeText(data.slackAccount.label.trim(), 150)})`
            : ''
        }`
      : 'Not connected';
    blocks.push(
      homeSection(
        `*Your Slack account*\n${slackStatus}\n${SLACK_ACCOUNT_CAPABILITY_TEXT}`,
      ),
    );
    blocks.push({
      type: 'actions',
      elements: [
        data.slackAccount.connected
          ? homeButton('Disconnect', HOME_SLACK_DISCONNECT_ACTION_ID, undefined, 'danger')
          : homeButton('Connect', HOME_SLACK_CONNECT_ACTION_ID, undefined, 'primary'),
      ],
    });
    blocks.push({ type: 'divider' });
  }

  if (data.usage) {
    blocks.push(homeSection(formatStats(data.usage)));
  }
  if (data.budget) {
    blocks.push(homeSection(formatBudget(data.budget)));
  }

  blocks.push(homeSection('*Memory*\nYour saved personal notes.'));
  if (data.personalNotes.length === 0) {
    blocks.push(homeSection('No saved personal notes yet.'));
  } else {
    const shownNotes = data.personalNotes.slice(0, HOME_MAX_NOTES);
    const noteLines = shownNotes.map(formatNoteLine);
    if (data.personalNotes.length > shownNotes.length) {
      noteLines.push(
        `_…and ${data.personalNotes.length - shownNotes.length} more note${data.personalNotes.length - shownNotes.length === 1 ? '' : 's'}._`,
      );
    }
    blocks.push(homeSection(noteLines.join('\n')));
    blocks.push({
      type: 'actions',
      elements: shownNotes.map((note) =>
        homeButton('Forget', HOME_MEMORY_FORGET_ACTION_ID, note.id),
      ),
    });
  }

  blocks.push(homeSection('*Scheduled tasks*\nYour upcoming scheduled runs.'));
  if (data.schedules.length === 0) {
    blocks.push(homeSection('No scheduled tasks.'));
  } else {
    const shownTasks = data.schedules.slice(0, HOME_MAX_TASKS);
    const taskLines = shownTasks.map(formatTaskLine);
    if (data.schedules.length > shownTasks.length) {
      taskLines.push(
        `_…and ${data.schedules.length - shownTasks.length} more task${data.schedules.length - shownTasks.length === 1 ? '' : 's'}. Use \`!tasks\` to see all._`,
      );
    }
    blocks.push(homeSection(taskLines.join('\n')));
    blocks.push({
      type: 'actions',
      elements: shownTasks.map((schedule) =>
        homeButton('Cancel', HOME_TASK_CANCEL_ACTION_ID, schedule.id, 'danger'),
      ),
    });
  }

  blocks.push({ type: 'divider' });
  blocks.push(
    homeSection('*Session reset*\nClear your saved conversation sessions so your next message starts fresh.'),
  );
  blocks.push({
    type: 'actions',
    elements: [homeButton('Reset session', HOME_RESET_ACTION_ID, undefined, 'danger')],
  });

  const safeBlocks = redactDeep(blocks).slice(0, HOME_MAX_BLOCKS);
  for (const block of safeBlocks) {
    if (block.type === 'section' && typeof block.text === 'object' && block.text !== null) {
      if ('text' in block.text && typeof block.text.text === 'string' && block.text.text.length > HOME_SECTION_MAX_CHARS) {
        block.text.text = `${block.text.text.slice(0, HOME_SECTION_MAX_CHARS - 1)}…`;
      }
    }
  }
  return { type: 'home', blocks: safeBlocks };
}

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------

export async function loadAppHome(
  deps: HomeDependencies,
  input: { userId: string; teamId: string },
): Promise<AppHomeData> {
  let connected = false;
  let connectionLabel = '';
  try {
    const status = deps.modelAccess.status(input.userId);
    connected = status.connected === true;
    connectionLabel = typeof status.label === 'string' ? status.label : '';
  } catch {
    // Fail closed to the disconnected state.
  }

  let preferences: { model?: string; effort?: Effort } = {};
  try {
    preferences = await readUserPreferences(deps.prefs, input.userId);
  } catch {
    // Default preferences on read failure.
  }

  let models: readonly ModelChoice[] = [];
  if (deps.listModels) {
    try {
      const listed = await deps.listModels(input.userId);
      if (Array.isArray(listed)) models = listed;
    } catch {
      models = [];
    }
  }

  let connectors: ConnectorSummary[] = [];
  try {
    const listed = await deps.connectors.list(input.userId);
    if (Array.isArray(listed)) connectors = listed;
  } catch {
    connectors = [];
  }

  let usage: UsageStats | undefined;
  try {
    usage = deps.usage.getStats(input.userId);
  } catch {
    usage = undefined;
  }

  let personalNotes: MemoryNote[] = [];
  try {
    const notes = deps.memory.notesFor({
      teamId: input.teamId,
      userId: input.userId,
      channelId: '',
      isDm: true,
    });
    if (Array.isArray(notes.personal)) personalNotes = [...notes.personal];
  } catch {
    personalNotes = [];
  }

  let schedules: Schedule[] = [];
  try {
    const listed = deps.schedules.listForUser(input.teamId, input.userId);
    if (Array.isArray(listed)) schedules = [...listed];
  } catch {
    schedules = [];
  }

  let slackAccount: AppHomeSlackAccount | undefined;
  if (deps.slackAccount && deps.slackAccount.configured !== false) {
    try {
      const status = deps.slackAccount.status(input.userId);
      slackAccount = {
        connected: status.connected === true,
        label: typeof status.label === 'string' ? status.label : '',
      };
    } catch {
      slackAccount = { connected: false, label: '' };
    }
  }

  return {
    userId: input.userId,
    connected,
    connectionLabel,
    ...(preferences.model ? { model: preferences.model } : {}),
    ...(preferences.effort ? { effort: preferences.effort } : {}),
    models,
    connectors,
    ...(usage ? { usage } : {}),
    personalNotes,
    schedules,
    ...(slackAccount ? { slackAccount } : {}),
  };
}

export async function buildHomeViewFor(
  deps: HomeDependencies,
  input: { userId: string; teamId: string },
): Promise<AppHomeView> {
  return buildAppHome(await loadAppHome(deps, input));
}

// ---------------------------------------------------------------------------
// Ownership-checked action handlers
// ---------------------------------------------------------------------------

function actionFailure(
  actionId: string,
  reason: string,
  message: string,
  userId?: string,
): HomeActionResult {
  return {
    ok: false,
    actionId,
    ...(userId ? { userId } : {}),
    reason,
    message,
  };
}

function safeErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.length > 0) {
    return redactSecrets(error.message).slice(0, 300);
  }
  return fallback;
}

function homeToolContext(input: {
  runId: string;
  userId: string;
  teamId: string;
  channelId: string;
  threadTs: string;
  isDm: boolean;
}): ToolContext {
  return {
    runId: input.runId,
    userId: input.userId,
    teamId: input.teamId,
    channelId: input.channelId,
    threadTs: input.threadTs,
    messageTs: '',
    isDm: input.isDm,
    scheduled: false,
    signal: new AbortController().signal,
  };
}

function wrapConnectorModal(modal: unknown): CommandModalView {
  const safe = redactDeep(modal) as CommandModalView;
  safe.blocks = safe.blocks.slice(0, HOME_MAX_BLOCKS);
  return safe;
}

function buildSlackConnectModal(url: string): CommandModalView {
  return wrapConnectorModal({
    type: 'modal',
    callback_id: HOME_SLACK_CONNECT_MODAL_CALLBACK_ID,
    title: homePlainText('Connect Slack account'),
    close: homePlainText('Close'),
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: SLACK_ACCOUNT_CAPABILITY_TEXT,
        },
      },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: 'This sign-in link is tied to your Slack account, expires after 10 minutes, and works once.',
        },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: homePlainText('Continue to Slack'),
            url,
            style: 'primary',
          },
        ],
      },
    ],
  });
}

function buildSlackDisconnectModal(): CommandModalView {
  return wrapConnectorModal({
    type: 'modal',
    callback_id: HOME_SLACK_DISCONNECT_MODAL_CALLBACK_ID,
    title: homePlainText('Disconnect Slack account'),
    submit: homePlainText('Disconnect'),
    close: homePlainText('Cancel'),
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: 'Disconnect your Slack account?\nChatGPT will no longer be able to use your Slack tools until you connect again.',
        },
      },
    ],
  });
}

export async function handleHomeAction(
  deps: HomeDependencies,
  body: HomeActionBody,
): Promise<HomeActionResult> {
  const actor = body.user?.id;
  const action = body.actions?.[0];
  const actionId = action?.action_id ?? '';
  if (!actor || !SLACK_USER_ID_PATTERN.test(actor)) {
    return actionFailure(actionId, 'unverified_user', 'Your Slack account could not be verified.');
  }
  if (!action || actionId.length === 0) {
    return actionFailure(actionId, 'invalid_action', 'That action is not supported.', actor);
  }
  const teamId = body.team?.id ?? body.team_id ?? body.user?.team_id ?? '';

  try {
    switch (actionId) {
      case HOME_MODEL_ACTION_ID: {
        const selected = action.selected_option?.value;
        if (selected === undefined || selected === null || selected === '') {
          return actionFailure(actionId, 'invalid_model', 'Choose a model.', actor);
        }
        if (selected === DEFAULT_PREFERENCE_VALUE) {
          await updateUserPreferences(deps.prefs, actor, { model: null });
          return {
            ok: true,
            actionId,
            userId: actor,
            refresh: true,
            message: 'Model reset to the workspace default.',
          };
        }
        if (!isValidModelName(selected)) {
          return actionFailure(actionId, 'invalid_model', 'That model is not valid.', actor);
        }
        await updateUserPreferences(deps.prefs, actor, { model: selected });
        return {
          ok: true,
          actionId,
          userId: actor,
          refresh: true,
          message: 'Model updated.',
        };
      }
      case HOME_EFFORT_ACTION_ID: {
        const selected = action.selected_option?.value;
        if (selected === undefined || selected === null || selected === '') {
          return actionFailure(actionId, 'invalid_effort', 'Choose an effort level.', actor);
        }
        if (selected === DEFAULT_PREFERENCE_VALUE) {
          await updateUserPreferences(deps.prefs, actor, { effort: null });
          return {
            ok: true,
            actionId,
            userId: actor,
            refresh: true,
            message: 'Effort reset to the workspace default.',
          };
        }
        if (!(EFFORTS as readonly string[]).includes(selected)) {
          return actionFailure(actionId, 'invalid_effort', 'That effort level is not valid.', actor);
        }
        await updateUserPreferences(deps.prefs, actor, { effort: selected as Effort });
        return {
          ok: true,
          actionId,
          userId: actor,
          refresh: true,
          message: 'Effort updated.',
        };
      }
      case HOME_RESET_ACTION_ID: {
        // Never read an identity from the button value: always reset only the
        // authenticated actor's own sessions.
        await deps.resetSession(actor);
        return {
          ok: true,
          actionId,
          userId: actor,
          refresh: false,
          message: 'Session reset. Your next message starts a fresh conversation.',
        };
      }
      case HOME_MEMORY_FORGET_ACTION_ID: {
        const noteId = typeof action.value === 'string' ? action.value.trim() : '';
        if (noteId.length === 0 || noteId.length > 200) {
          return actionFailure(actionId, 'invalid_note', 'That note could not be found.', actor);
        }
        if (teamId.length === 0) {
          return actionFailure(actionId, 'unverified_workspace', 'Your workspace could not be verified.', actor);
        }
        const visible = deps.memory.notesFor({
          teamId,
          userId: actor,
          channelId: '',
          isDm: true,
        });
        if (!visible.personal.some((note) => note.id === noteId)) {
          return actionFailure(actionId, 'not_found', 'That note could not be found.', actor);
        }
        const forget = deps.memory.tools().find((tool) => tool.name === 'forget');
        if (!forget) {
          return actionFailure(actionId, 'unavailable', 'Notes cannot be deleted right now.', actor);
        }
        const result = await forget.run(
          { id: noteId },
          homeToolContext({
            runId: `home-memory:${actor}`,
            userId: actor,
            teamId,
            channelId: '',
            threadTs: '',
            isDm: true,
          }),
        );
        if (result.isError) {
          return actionFailure(actionId, 'failed', 'That note could not be found.', actor);
        }
        return {
          ok: true,
          actionId,
          userId: actor,
          refresh: true,
          message: 'Note deleted.',
        };
      }
      case HOME_TASK_CANCEL_ACTION_ID: {
        const scheduleId = typeof action.value === 'string' ? action.value.trim() : '';
        if (scheduleId.length === 0 || scheduleId.length > 200) {
          return actionFailure(actionId, 'invalid_schedule', 'That scheduled task could not be found.', actor);
        }
        if (teamId.length === 0) {
          return actionFailure(actionId, 'unverified_workspace', 'Your workspace could not be verified.', actor);
        }
        const schedule = deps.schedules
          .listForUser(teamId, actor)
          .find((candidate) => candidate.id === scheduleId);
        if (!schedule) {
          return actionFailure(actionId, 'not_found', 'That scheduled task could not be found.', actor);
        }
        const cancel = deps.schedules.tools().find((tool) => tool.name === 'cancel_schedule');
        if (!cancel) {
          return actionFailure(actionId, 'unavailable', 'Scheduled tasks cannot be cancelled right now.', actor);
        }
        const result = await cancel.run(
          { id: scheduleId },
          homeToolContext({
            runId: `home-schedule:${actor}`,
            userId: actor,
            teamId,
            channelId: schedule.destination.channelId,
            threadTs: schedule.destination.threadTs ?? '',
            isDm: schedule.destination.isDm,
          }),
        );
        if (result.isError) {
          return actionFailure(actionId, 'failed', 'That scheduled task could not be cancelled.', actor);
        }
        return {
          ok: true,
          actionId,
          userId: actor,
          refresh: true,
          message: 'Scheduled task cancelled.',
        };
      }
      case HOME_SLACK_CONNECT_ACTION_ID: {
        if (!deps.slackAccount || deps.slackAccount.configured === false) {
          return actionFailure(
            actionId,
            'not_configured',
            'Slack account connection is not configured on this bot.',
            actor,
          );
        }
        if (teamId.length === 0) {
          return actionFailure(actionId, 'unverified_workspace', 'Your workspace could not be verified.', actor);
        }
        let url: string;
        try {
          url = deps.slackAccount.connectUrl({ userId: actor, teamId });
        } catch {
          return actionFailure(
            actionId,
            'failed',
            'Could not create a Slack sign-in link. Please try again.',
            actor,
          );
        }
        if (typeof url !== 'string' || url.length === 0) {
          return actionFailure(
            actionId,
            'failed',
            'Could not create a Slack sign-in link. Please try again.',
            actor,
          );
        }
        return {
          ok: true,
          actionId,
          userId: actor,
          refresh: false,
          modal: buildSlackConnectModal(url),
        };
      }
      case HOME_SLACK_DISCONNECT_ACTION_ID: {
        if (!deps.slackAccount || deps.slackAccount.configured === false) {
          return actionFailure(
            actionId,
            'not_configured',
            'Slack account connection is not configured on this bot.',
            actor,
          );
        }
        if (teamId.length === 0) {
          return actionFailure(actionId, 'unverified_workspace', 'Your workspace could not be verified.', actor);
        }
        return {
          ok: true,
          actionId,
          userId: actor,
          refresh: false,
          modal: buildSlackDisconnectModal(),
        };
      }
      case CONNECTORS_ADD_ACTION_ID: {
        return {
          ok: true,
          actionId,
          userId: actor,
          refresh: false,
          modal: wrapConnectorModal(buildAddConnectorModal()),
        };
      }
      case CONNECTORS_EDIT_ACTION_ID:
      case CONNECTORS_REMOVE_ACTION_ID: {
        const connectorId = typeof action.value === 'string' ? action.value.trim() : '';
        if (connectorId.length === 0 || connectorId.length > 200) {
          return actionFailure(actionId, 'not_found', 'That connector could not be found.', actor);
        }
        const connector = await deps.connectors.get(actor, connectorId);
        if (!connector || connector.userId !== actor) {
          return actionFailure(actionId, 'not_found', 'That connector could not be found.', actor);
        }
        const modal =
          actionId === CONNECTORS_EDIT_ACTION_ID
            ? buildEditConnectorModal(connector)
            : buildRemoveConnectorModal(connector);
        return {
          ok: true,
          actionId,
          userId: actor,
          refresh: false,
          modal: wrapConnectorModal(modal),
        };
      }
      default:
        return actionFailure(actionId, 'unknown_action', 'That action is not supported.', actor);
    }
  } catch (error) {
    return actionFailure(
      actionId,
      'failed',
      safeErrorMessage(error, 'That action could not be completed right now.'),
      actor,
    );
  }
}

// ---------------------------------------------------------------------------
// Connector modal submissions opened from the App Home
// ---------------------------------------------------------------------------

function mapConnectorSubmissionError(error: unknown): {
  blockId?: string;
  message: string;
} {
  if (error instanceof ConnectorFormError) {
    return {
      ...(error.blockId ? { blockId: error.blockId } : {}),
      message: redactSecrets(error.message).slice(0, 300),
    };
  }
  if (error instanceof ConnectorError) {
    const message = redactSecrets(error.message).slice(0, 300);
    switch (error.code) {
      case 'blocked_address':
      case 'dns_failure':
      case 'invalid_url':
        return { blockId: CONNECTOR_URL_BLOCK_ID, message };
      case 'invalid_header':
        return { blockId: CONNECTOR_HEADERS_BLOCK_ID, message };
      case 'invalid_request':
        return {
          blockId: /name/i.test(error.message)
            ? CONNECTOR_NAME_BLOCK_ID
            : CONNECTOR_URL_BLOCK_ID,
          message,
        };
      default:
        return { message };
    }
  }
  return { message: 'That change could not be saved right now.' };
}

function connectorErrorResponse(error: unknown): {
  ok: false;
  response: ViewResponse;
  message: string;
} {
  const mapped = mapConnectorSubmissionError(error);
  if (mapped.blockId) {
    return {
      ok: false,
      response: {
        response_action: 'errors',
        errors: { [mapped.blockId]: mapped.message },
      },
      message: mapped.message,
    };
  }
  return {
    ok: false,
    response: { response_action: 'clear' },
    message: mapped.message,
  };
}

export type HomeViewSubmissionPlan =
  | { kind: 'respond'; result: HomeViewSubmissionResult }
  | {
      kind: 'ack';
      callbackId: string;
      userId: string;
      response: ViewResponse;
      complete: () => Promise<HomeViewSubmissionResult>;
    };

function viewSubmissionFailure(
  callbackId: string,
  userId: string | undefined,
  message: string,
  response: ViewResponse = { response_action: 'clear' },
): HomeViewSubmissionPlan {
  return {
    kind: 'respond',
    result: {
      ok: false,
      callbackId,
      ...(userId ? { userId } : {}),
      response,
      refresh: false,
      message,
    },
  };
}

/**
 * Phase one of a connector modal submission: validate only local form input.
 * DNS resolution, store writes and ownership lookups that can be slow run in
 * `complete()` after the submission has been acknowledged.
 */
export async function prepareHomeViewSubmission(
  deps: HomeDependencies,
  body: SlackViewSubmissionBody,
): Promise<HomeViewSubmissionPlan> {
  const callbackId = body.view?.callback_id ?? '';
  const actor = body.user?.id;
  if (!actor || !SLACK_USER_ID_PATTERN.test(actor)) {
    return viewSubmissionFailure(callbackId, undefined, 'Your Slack account could not be verified.');
  }
  if (
    callbackId !== CONNECTORS_ADD_MODAL_CALLBACK_ID &&
    callbackId !== CONNECTORS_EDIT_MODAL_CALLBACK_ID &&
    callbackId !== CONNECTORS_REMOVE_MODAL_CALLBACK_ID &&
    callbackId !== HOME_SLACK_DISCONNECT_MODAL_CALLBACK_ID
  ) {
    return viewSubmissionFailure(callbackId, actor, 'That form is not supported.');
  }
  const view = (body.view ?? {}) as unknown as SlackViewState;

  if (callbackId === HOME_SLACK_DISCONNECT_MODAL_CALLBACK_ID) {
    if (!deps.slackAccount || deps.slackAccount.configured === false) {
      return viewSubmissionFailure(
        callbackId,
        actor,
        'Slack account connection is not configured on this bot.',
      );
    }
    const teamId = body.team?.id ?? body.user?.team_id ?? '';
    if (teamId.length === 0) {
      return viewSubmissionFailure(
        callbackId,
        actor,
        'Your workspace could not be verified.',
      );
    }
    const account = deps.slackAccount;
    return {
      kind: 'ack',
      callbackId,
      userId: actor,
      response: { response_action: 'clear' },
      complete: async () => {
        try {
          await account.disconnect(actor);
          return {
            ok: true,
            callbackId,
            userId: actor,
            response: { response_action: 'clear' },
            refresh: true,
            message: 'Slack account disconnected.',
          };
        } catch (error) {
          return {
            ok: false,
            callbackId,
            userId: actor,
            response: { response_action: 'clear' },
            refresh: false,
            message: safeErrorMessage(
              error,
              'That Slack account could not be disconnected right now.',
            ),
          };
        }
      },
    };
  }

  if (callbackId === CONNECTORS_ADD_MODAL_CALLBACK_ID) {
    let form: ConnectorFormSubmission;
    try {
      form = parseConnectorFormSubmission(view);
    } catch (error) {
      const mapped = connectorErrorResponse(error);
      return {
        kind: 'respond',
        result: {
          ok: false,
          callbackId,
          userId: actor,
          response: mapped.response,
          refresh: false,
          message: mapped.message,
        },
      };
    }
    return {
      kind: 'ack',
      callbackId,
      userId: actor,
      response: { response_action: 'clear' },
      complete: async () => {
        try {
          await deps.connectors.addConnector(actor, {
            name: form.name,
            url: form.url,
            headers: form.headers.set,
          });
          return {
            ok: true,
            callbackId,
            userId: actor,
            response: { response_action: 'clear' },
            refresh: true,
            message: 'Connector added.',
          };
        } catch (error) {
          const mapped = connectorErrorResponse(error);
          return {
            ok: false,
            callbackId,
            userId: actor,
            response: { response_action: 'clear' },
            refresh: false,
            message: mapped.message,
          };
        }
      },
    };
  }

  if (callbackId === CONNECTORS_EDIT_MODAL_CALLBACK_ID) {
    let connectorId: string;
    try {
      connectorId = parseConnectorIdSubmission(view);
    } catch (error) {
      const mapped = connectorErrorResponse(error);
      return {
        kind: 'respond',
        result: {
          ok: false,
          callbackId,
          userId: actor,
          response: mapped.response,
          refresh: false,
          message: mapped.message,
        },
      };
    }
    const existing = await deps.connectors.get(actor, connectorId);
    if (!existing || existing.userId !== actor) {
      return viewSubmissionFailure(callbackId, actor, 'That connector could not be found.');
    }
    let form: ConnectorFormSubmission;
    try {
      form = parseConnectorFormSubmission(view, {
        existingHeaderNames: existing.headerNames,
      });
    } catch (error) {
      const mapped = connectorErrorResponse(error);
      return {
        kind: 'respond',
        result: {
          ok: false,
          callbackId,
          userId: actor,
          response: mapped.response,
          refresh: false,
          message: mapped.message,
        },
      };
    }
    return {
      kind: 'ack',
      callbackId,
      userId: actor,
      response: { response_action: 'clear' },
      complete: async () => {
        try {
          await deps.connectors.updateConnector(actor, connectorId, {
            name: form.name,
            url: form.url,
            headers: form.headers,
          });
          return {
            ok: true,
            callbackId,
            userId: actor,
            response: { response_action: 'clear' },
            refresh: true,
            message: 'Connector updated.',
          };
        } catch (error) {
          const mapped = connectorErrorResponse(error);
          return {
            ok: false,
            callbackId,
            userId: actor,
            response: { response_action: 'clear' },
            refresh: false,
            message: mapped.message,
          };
        }
      },
    };
  }

  let connectorId: string;
  try {
    ({ connectorId } = parseRemoveConnectorSubmission(view));
  } catch (error) {
    const mapped = connectorErrorResponse(error);
    return {
      kind: 'respond',
      result: {
        ok: false,
        callbackId,
        userId: actor,
        response: mapped.response,
        refresh: false,
        message: mapped.message,
      },
    };
  }
  const existing = await deps.connectors.get(actor, connectorId);
  if (!existing || existing.userId !== actor) {
    return viewSubmissionFailure(callbackId, actor, 'That connector could not be found.');
  }
  return {
    kind: 'ack',
    callbackId,
    userId: actor,
    response: { response_action: 'clear' },
    complete: async () => {
      try {
        const removed = await deps.connectors.removeConnector(actor, connectorId);
        if (!removed) {
          return {
            ok: false,
            callbackId,
            userId: actor,
            response: { response_action: 'clear' },
            refresh: false,
            message: 'That connector could not be found.',
          };
        }
        return {
          ok: true,
          callbackId,
          userId: actor,
          response: { response_action: 'clear' },
          refresh: true,
          message: 'Connector removed.',
        };
      } catch (error) {
        const mapped = connectorErrorResponse(error);
        return {
          ok: false,
          callbackId,
          userId: actor,
          response: { response_action: 'clear' },
          refresh: false,
          message: mapped.message,
        };
      }
    },
  };
}

export async function handleHomeViewSubmission(
  deps: HomeDependencies,
  body: SlackViewSubmissionBody,
): Promise<HomeViewSubmissionResult> {
  const plan = await prepareHomeViewSubmission(deps, body);
  if (plan.kind === 'respond') return plan.result;
  return plan.complete();
}
