import { randomUUID } from 'node:crypto';
import type { types as SlackTypes } from '@slack/bolt';
import { z } from 'zod';
import type { ToolContext, ToolDef, ToolResult } from './contracts';

type SlackBlock = SlackTypes.KnownBlock;

export const ASK_USER_TOOL_NAME = 'ask_user';
export const ASK_USER_ACTION_ID = 'chatgpt_ask_user_open';
export const ASK_USER_CALLBACK_ID = 'chatgpt_ask_user_modal';
export const ASK_USER_EXPIRY_MS = 10 * 60_000;

const MAX_QUESTIONS = 4;
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 4;
const MAX_QUESTION_CHARS = 300;
const MAX_OPTION_CHARS = 150;
const USED_RETENTION_MS = 60 * 60_000;
const NEUTRALIZED_MENTION = /<!(?:channel|here|everyone|subteam\^[^>]+)>/g;

export type TimerHandle = ReturnType<typeof setTimeout>;
type ScheduleTimer = (callback: () => void, delayMs: number) => TimerHandle;
type CancelTimer = (handle: TimerHandle) => void;

export const askUserQuestionSchema = z.object({
  question: z.string().trim().min(1).max(MAX_QUESTION_CHARS),
  options: z
    .array(z.string().trim().min(1).max(MAX_OPTION_CHARS))
    .min(MIN_OPTIONS)
    .max(MAX_OPTIONS),
  multiSelect: z.boolean().optional(),
  allowFreeText: z.boolean().optional(),
});

export const askUserInputSchema = z.object({
  questions: z.array(askUserQuestionSchema).min(1).max(MAX_QUESTIONS),
});

export type AskUserQuestion = z.infer<typeof askUserQuestionSchema>;
export type AskUserInput = z.infer<typeof askUserInputSchema>;

export type AskUserAnswer = {
  question: string;
  selectedOptions: string[];
  freeText?: string;
};

export type AskUserSlackClient = {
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
  views: {
    open(params: {
      trigger_id: string;
      view: SlackTypes.View;
    }): Promise<{ ok?: boolean; error?: string }>;
  };
};

export type AskUserServiceOptions = {
  client: AskUserSlackClient;
  now: () => number;
  expiryMs?: number;
  newId?: () => string;
  scheduleTimeout?: ScheduleTimer;
  cancelTimeout?: CancelTimer;
};

export type AskUserActionDenialReason =
  | 'invalid_payload'
  | 'unknown_action'
  | 'unknown_request'
  | 'already_resolved'
  | 'expired'
  | 'unauthorized'
  | 'wrong_team'
  | 'wrong_channel'
  | 'wrong_message'
  | 'missing_trigger_id'
  | 'views_open_failed';

const ACTION_MESSAGES: Record<AskUserActionDenialReason, string> = {
  invalid_payload: 'The question request was malformed.',
  unknown_action: 'Unrecognized question action.',
  unknown_request: 'This question request is no longer available.',
  already_resolved: 'This question has already been answered.',
  expired: 'This question has expired.',
  unauthorized: 'Only the requester can answer these questions.',
  wrong_team: 'This question belongs to a different workspace.',
  wrong_channel: 'This question belongs to a different channel.',
  wrong_message: 'This question belongs to a different message.',
  missing_trigger_id: 'The button interaction is missing a trigger id.',
  views_open_failed: 'The question form could not be opened.',
};

export type AskUserActionOutcome =
  | { status: 'opened' }
  | { status: 'denied'; reason: AskUserActionDenialReason; message: string };

export type AskUserSubmissionRejectionReason =
  | 'invalid_payload'
  | 'wrong_view'
  | 'unknown_request'
  | 'already_resolved'
  | 'expired'
  | 'unauthorized'
  | 'wrong_team'
  | 'invalid_answers';

export type AskUserViewResponse =
  | { response_action: 'clear' }
  | { response_action: 'errors'; errors: Record<string, string> };

export type AskUserSubmissionOutcome =
  | { status: 'answered'; answers: AskUserAnswer[]; response: AskUserViewResponse }
  | {
      status: 'rejected';
      reason: AskUserSubmissionRejectionReason;
      message: string;
      response: AskUserViewResponse;
    };

const REJECTION_MESSAGES: Record<AskUserSubmissionRejectionReason, string> = {
  invalid_payload: 'The submitted form was malformed.',
  wrong_view: 'The submitted form does not match this request.',
  unknown_request: 'This question request is no longer available.',
  already_resolved: 'This question has already been answered.',
  expired: 'This question has expired.',
  unauthorized: 'Only the requester can answer these questions.',
  wrong_team: 'This question belongs to a different workspace.',
  invalid_answers: 'Some questions still need an answer.',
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
  trigger_id: z.string().optional(),
  action: z.object({ action_id: z.string().optional(), value: z.string().optional() }).optional(),
  actions: z.array(z.object({ action_id: z.string().optional(), value: z.string().optional() })).optional(),
});

const viewStateValueSchema = z.object({
  value: z.string().nullable().optional(),
  selected_option: z.object({ value: z.string().optional() }).nullable().optional(),
  selected_options: z.array(z.object({ value: z.string().optional() })).nullable().optional(),
});

const submissionBodySchema = z.object({
  type: z.string().optional(),
  team_id: z.string().optional(),
  team: z.object({ id: z.string().optional() }).optional(),
  user: z.object({ id: z.string().optional() }).optional(),
  view: z
    .object({
      callback_id: z.string().optional(),
      private_metadata: z.string().optional(),
      team_id: z.string().optional(),
      state: z
        .object({
          values: z.record(z.string(), z.record(z.string(), viewStateValueSchema)),
        })
        .optional(),
    })
    .optional(),
});

type ViewStateValue = z.infer<typeof viewStateValueSchema>;

function defaultScheduleTimeout(callback: () => void, delayMs: number): TimerHandle {
  const handle = setTimeout(callback, delayMs);
  handle.unref?.();
  return handle;
}

function neutralizeMentions(text: string): string {
  return text.replace(NEUTRALIZED_MENTION, (match) => `<${'\u200B'}${match.slice(1)}`);
}

function deniedAction(reason: AskUserActionDenialReason): AskUserActionOutcome {
  return { status: 'denied', reason, message: ACTION_MESSAGES[reason] };
}

function rejected(
  reason: AskUserSubmissionRejectionReason,
  response: AskUserViewResponse,
  message = REJECTION_MESSAGES[reason],
): AskUserSubmissionOutcome {
  return { status: 'rejected', reason, message, response };
}

function buildAskUserModal(id: string, questions: AskUserQuestion[]): SlackTypes.View {
  const blocks: SlackTypes.KnownBlock[] = [];
  questions.forEach((question, questionIndex) => {
    const optionBlockId = `ask_q_${questionIndex}_options`;
    const options = question.options.map((text, optionIndex) => ({
      text: { type: 'plain_text' as const, text: neutralizeMentions(text) },
      value: String(optionIndex),
    }));
    const element: SlackTypes.Checkboxes | SlackTypes.RadioButtons = question.multiSelect
      ? { type: 'checkboxes', action_id: optionBlockId, options }
      : { type: 'radio_buttons', action_id: optionBlockId, options };
    blocks.push({
      type: 'input',
      block_id: optionBlockId,
      label: { type: 'plain_text', text: neutralizeMentions(question.question) },
      optional: true,
      element,
    });
    if (question.allowFreeText) {
      const textBlockId = `ask_q_${questionIndex}_text`;
      blocks.push({
        type: 'input',
        block_id: textBlockId,
        label: { type: 'plain_text', text: 'Additional text (optional)' },
        optional: true,
        element: {
          type: 'plain_text_input',
          action_id: `${textBlockId}_input`,
          multiline: true,
        },
      });
    }
  });
  return {
    type: 'modal',
    callback_id: ASK_USER_CALLBACK_ID,
    private_metadata: id,
    title: { type: 'plain_text', text: 'ChatGPT needs input' },
    submit: { type: 'plain_text', text: 'Submit' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks,
  };
}

function buildQuestionCard(id: string, questionCount: number, expiryMs: number): SlackBlock[] {
  const wholeMinutes = expiryMs >= 60_000 && expiryMs % 60_000 === 0;
  const quantity = wholeMinutes
    ? expiryMs / 60_000
    : Math.max(1, Math.round(expiryMs / 1000));
  const unit = wholeMinutes ? 'minute' : 'second';
  const expiryText = `${quantity} ${quantity === 1 ? unit : `${unit}s`}`;
  return [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*ChatGPT needs your input*\nAnswer ${questionCount} ${
          questionCount === 1 ? 'question' : 'questions'
        } to continue. Only the requester can open and submit this form.`,
      },
    },
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: 'Answer questions' },
          style: 'primary',
          action_id: ASK_USER_ACTION_ID,
          value: id,
        },
      ],
    },
    {
      type: 'context',
      elements: [{ type: 'mrkdwn', text: `Expires in ${expiryText}.` }],
    },
  ];
}

function buildResolvedCard(outcomeText: string): SlackBlock[] {
  return [
    {
      type: 'section',
      text: { type: 'mrkdwn', text: `*ChatGPT needs your input*\n${outcomeText}` },
    },
  ];
}

function parseAnswers(
  values: Record<string, Record<string, ViewStateValue>>,
  questions: AskUserQuestion[],
):
  | { ok: true; answers: AskUserAnswer[] }
  | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const answers: AskUserAnswer[] = [];
  questions.forEach((question, questionIndex) => {
    const optionBlockId = `ask_q_${questionIndex}_options`;
    const optionState = values[optionBlockId]?.[optionBlockId];
    const rawSelected = optionState?.selected_options
      ? optionState.selected_options
      : optionState?.selected_option
        ? [optionState.selected_option]
        : [];
    const selectedIndexes: number[] = [];
    let invalidSelection = false;
    for (const item of rawSelected) {
      const value = item.value;
      if (value === undefined || !/^(?:0|[1-9][0-9]*)$/.test(value)) {
        invalidSelection = true;
        continue;
      }
      const optionIndex = Number.parseInt(value, 10);
      if (optionIndex < 0 || optionIndex >= question.options.length) {
        invalidSelection = true;
        continue;
      }
      if (!selectedIndexes.includes(optionIndex)) selectedIndexes.push(optionIndex);
    }
    if (!question.multiSelect && selectedIndexes.length > 1) invalidSelection = true;

    let freeText: string | undefined;
    if (question.allowFreeText) {
      const textBlockId = `ask_q_${questionIndex}_text`;
      const textState = values[textBlockId]?.[`${textBlockId}_input`];
      if (typeof textState?.value === 'string') {
        const trimmed = textState.value.trim();
        if (trimmed.length > 0) freeText = trimmed;
      }
    }

    if (invalidSelection) {
      errors[optionBlockId] = 'Choose from the listed options.';
      return;
    }
    selectedIndexes.sort((left, right) => left - right);
    const selectedOptions = selectedIndexes
      .map((optionIndex) => question.options[optionIndex])
      .filter((option): option is string => option !== undefined);
    if (selectedOptions.length === 0 && freeText === undefined) {
      errors[optionBlockId] = question.allowFreeText
        ? 'Choose at least one option or enter some text.'
        : 'Choose an option.';
      return;
    }
    const answer: AskUserAnswer = {
      question: question.question,
      selectedOptions,
    };
    if (freeText !== undefined) answer.freeText = freeText;
    answers.push(answer);
  });

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, answers };
}

type PendingQuestion = {
  id: string;
  questions: AskUserQuestion[];
  ctx: ToolContext;
  channelId: string;
  messageTs: string;
  expiresAt: number;
  claim(): boolean;
  finalize(result: ToolResult, updateCard: boolean): Promise<void>;
};

export class AskUserService {
  private readonly client: AskUserSlackClient;
  private readonly now: () => number;
  private readonly expiryMs: number;
  private readonly newId: () => string;
  private readonly scheduleTimeout: ScheduleTimer;
  private readonly cancelTimeout: CancelTimer;
  private readonly pending = new Map<string, PendingQuestion>();
  private readonly used = new Map<string, number>();
  readonly tool: ToolDef;

  constructor(options: AskUserServiceOptions) {
    this.client = options.client;
    this.now = options.now;
    this.expiryMs = options.expiryMs ?? ASK_USER_EXPIRY_MS;
    this.newId = options.newId ?? randomUUID;
    this.scheduleTimeout = options.scheduleTimeout ?? defaultScheduleTimeout;
    this.cancelTimeout = options.cancelTimeout ?? ((handle) => clearTimeout(handle));
    this.tool = {
      name: ASK_USER_TOOL_NAME,
      description:
        'Ask the Slack user who requested this run clarifying questions. Provide 1-4 questions, each with 2-4 options; each question may allow selecting multiple options and/or entering free text. Posts a card that opens a form only for the requester. Unavailable in scheduled runs.',
      input: askUserInputSchema,
      readOnly: true,
      run: (input, ctx) => this.run(input, ctx),
    };
  }

  private pruneUsed(currentTime: number): void {
    for (const [id, expiresAt] of this.used) {
      if (currentTime >= expiresAt + USED_RETENTION_MS) this.used.delete(id);
    }
  }

  private rejectionReasonForMissing(id: string, currentTime: number): AskUserSubmissionRejectionReason {
    const usedExpiresAt = this.used.get(id);
    if (usedExpiresAt === undefined) return 'unknown_request';
    return currentTime >= usedExpiresAt ? 'expired' : 'already_resolved';
  }

  private async run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.scheduled) {
      return { text: 'ask_user is unavailable in scheduled runs.', isError: true };
    }
    if (ctx.signal.aborted) {
      return { text: 'The question was cancelled before it could be asked.', isError: true };
    }
    const parsed = askUserInputSchema.safeParse(input);
    if (!parsed.success) {
      return { text: 'Invalid ask_user input.', isError: true };
    }
    const questions = parsed.data.questions;
    const startedAt = this.now();
    this.pruneUsed(startedAt);
    const id = this.newId();
    const expiresAt = startedAt + this.expiryMs;
    const cardBlocks = buildQuestionCard(id, questions.length, this.expiryMs);
    const result = Promise.withResolvers<ToolResult>();
    let settled = false;
    let finalResult: ToolResult | undefined;
    let timerHandle: TimerHandle | undefined;
    let record: PendingQuestion;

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

    const finalize = (outcome: ToolResult, updateCard: boolean): Promise<void> => {
      finalResult = outcome;
      result.resolve(outcome);
      if (updateCard && record.messageTs.length > 0) {
        void this.updateCard(
          record,
          outcome.isError === true ? 'This question form is closed.' : 'Answered. Thank you.',
        );
      }
      return Promise.resolve();
    };

    const onAbort = (): void => {
      if (claim()) {
        void finalize({ text: 'The question was cancelled.', isError: true }, true);
      }
    };

    record = {
      id,
      questions,
      ctx,
      channelId: ctx.channelId,
      messageTs: '',
      expiresAt,
      claim,
      finalize,
    };

    ctx.signal.addEventListener('abort', onAbort, { once: true });
    timerHandle = this.scheduleTimeout(
      () => {
        if (claim()) {
          void finalize(
            { text: 'The user did not answer before the question expired.', isError: true },
            true,
          );
        }
      },
      Math.max(0, expiresAt - this.now()),
    );

    let posted: { ok?: boolean; ts?: string } | undefined;
    try {
      posted = await this.client.chat.postMessage({
        channel: ctx.channelId,
        thread_ts: ctx.threadTs,
        text: 'ChatGPT needs your input',
        blocks: cardBlocks,
        unfurl_links: false,
        unfurl_media: false,
      });
    } catch {
      if (claim()) {
        await finalize({ text: 'Could not post the question card to Slack.', isError: true }, false);
      }
      return result.promise;
    }
    if (!posted || posted.ok === false || typeof posted.ts !== 'string' || posted.ts.length === 0) {
      if (claim()) {
        await finalize({ text: 'Could not post the question card to Slack.', isError: true }, false);
      }
      return result.promise;
    }

    record.messageTs = posted.ts;
    if (!settled) {
      this.pending.set(id, record);
    } else if (finalResult) {
      const closed =
        finalResult.isError === true ? 'This question form is closed.' : 'Answered. Thank you.';
      void this.updateCard(record, closed);
    }
    return result.promise;
  }

  async handleAction(body: unknown): Promise<AskUserActionOutcome> {
    const parsed = actionBodySchema.safeParse(body);
    if (!parsed.success) return deniedAction('invalid_payload');
    const payload = parsed.data;
    const action = payload.action ?? payload.actions?.[0];
    if (action?.action_id !== ASK_USER_ACTION_ID) return deniedAction('unknown_action');
    const id = action.value;
    if (typeof id !== 'string' || id.length === 0) return deniedAction('invalid_payload');

    const pending = this.pending.get(id);
    if (!pending) {
      const usedExpiresAt = this.used.get(id);
      if (usedExpiresAt !== undefined) {
        return deniedAction(this.now() >= usedExpiresAt ? 'expired' : 'already_resolved');
      }
      return deniedAction('unknown_request');
    }

    const currentTime = this.now();
    if (currentTime >= pending.expiresAt) {
      if (pending.claim()) {
        await pending.finalize(
          { text: 'The user did not answer before the question expired.', isError: true },
          true,
        );
      }
      return deniedAction('expired');
    }

    const userId = payload.user?.id;
    if (userId !== pending.ctx.userId) return deniedAction('unauthorized');
    const teamId = payload.team_id ?? payload.team?.id;
    if (teamId !== undefined && teamId !== pending.ctx.teamId) return deniedAction('wrong_team');
    const channelId = payload.channel?.id ?? payload.container?.channel_id;
    if (channelId !== pending.channelId) return deniedAction('wrong_channel');
    const messageTs = payload.message?.ts ?? payload.container?.message_ts;
    if (messageTs !== pending.messageTs) return deniedAction('wrong_message');
    const triggerId = payload.trigger_id;
    if (typeof triggerId !== 'string' || triggerId.length === 0) {
      return deniedAction('missing_trigger_id');
    }

    const view = buildAskUserModal(pending.id, pending.questions);
    try {
      const opened = await this.client.views.open({ trigger_id: triggerId, view });
      if (!opened || opened.ok === false) return deniedAction('views_open_failed');
    } catch {
      return deniedAction('views_open_failed');
    }
    return { status: 'opened' };
  }

  async handleViewSubmission(body: unknown): Promise<AskUserSubmissionOutcome> {
    const parsed = submissionBodySchema.safeParse(body);
    if (!parsed.success) {
      return rejected('invalid_payload', { response_action: 'clear' });
    }
    const payload = parsed.data;
    const view = payload.view;
    if (
      payload.type !== 'view_submission' ||
      !view ||
      view.callback_id !== ASK_USER_CALLBACK_ID ||
      typeof view.private_metadata !== 'string' ||
      view.private_metadata.length === 0
    ) {
      return rejected('wrong_view', { response_action: 'clear' });
    }
    const id = view.private_metadata;
    const pending = this.pending.get(id);
    if (!pending) {
      const reason = this.rejectionReasonForMissing(id, this.now());
      return rejected(reason, { response_action: 'clear' });
    }

    const currentTime = this.now();
    if (currentTime >= pending.expiresAt) {
      if (pending.claim()) {
        await pending.finalize(
          { text: 'The user did not answer before the question expired.', isError: true },
          true,
        );
      }
      return rejected('expired', { response_action: 'clear' });
    }

    const userId = payload.user?.id;
    if (userId !== pending.ctx.userId) {
      return rejected('unauthorized', { response_action: 'clear' });
    }
    const teamId = payload.team_id ?? payload.team?.id ?? view.team_id;
    if (teamId !== undefined && teamId !== pending.ctx.teamId) {
      return rejected('wrong_team', { response_action: 'clear' });
    }

    const values = view.state?.values ?? {};
    const answers = parseAnswers(values, pending.questions);
    if (!answers.ok) {
      return rejected('invalid_answers', { response_action: 'errors', errors: answers.errors });
    }

    if (!pending.claim()) {
      return rejected('already_resolved', { response_action: 'clear' });
    }
    const toolResult: ToolResult = {
      text: JSON.stringify({ answers: answers.answers }, null, 2),
    };
    void pending.finalize(toolResult, true);
    return {
      status: 'answered',
      answers: answers.answers,
      response: { response_action: 'clear' },
    };
  }

  private async updateCard(record: PendingQuestion, outcomeText: string): Promise<void> {
    const chat = this.client.chat;
    if (typeof chat.update !== 'function' || record.messageTs.length === 0) return;
    try {
      await chat.update({
        channel: record.channelId,
        ts: record.messageTs,
        text: 'ChatGPT needs your input',
        blocks: buildResolvedCard(outcomeText),
      });
    } catch {
      // The answer is already recorded; a failed card refresh must not change it.
    }
  }
}

export function createAskUserService(options: AskUserServiceOptions): AskUserService {
  return new AskUserService(options);
}
