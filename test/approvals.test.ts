import { describe, expect, test } from 'bun:test';
import type { types as SlackTypes } from '@slack/bolt';
import {
  APPROVAL_ACTION_IDS,
  APPROVAL_EXPIRY_MS,
  createApprovalRegistry,
} from '../src/approvals';
import {
  ASK_USER_ACTION_ID,
  ASK_USER_CALLBACK_ID,
  ASK_USER_EXPIRY_MS,
  createAskUserService,
  type AskUserSlackClient,
  type TimerHandle,
} from '../src/askUser';
import type { ApprovalRequest, ToolContext } from '../src/contracts';

type PostedMessage = {
  channel: string;
  thread_ts?: string;
  text: string;
  blocks: SlackTypes.KnownBlock[];
  ts: string;
};

type UpdatedMessage = {
  channel: string;
  ts: string;
  text: string;
  blocks?: SlackTypes.KnownBlock[];
};

type OpenedView = {
  trigger_id: string;
  view: SlackTypes.View;
};

function makeSlackFake() {
  const state = {
    posts: [] as PostedMessage[],
    updates: [] as UpdatedMessage[],
    views: [] as OpenedView[],
    failPost: false,
    postOkFalse: false,
    failOpen: false,
  };
  let tsCounter = 1;
  const client: AskUserSlackClient = {
    chat: {
      postMessage: async (params) => {
        if (state.failPost) throw new Error('slack down');
        if (state.postOkFalse) return { ok: false, error: 'channel_not_found' };
        const ts = `1700000000.${String(tsCounter).padStart(4, '0')}`;
        tsCounter += 1;
        state.posts.push({ ...params, ts });
        return { ok: true, ts };
      },
      update: async (params) => {
        state.updates.push({ ...params });
        return { ok: true };
      },
    },
    views: {
      open: async (params) => {
        if (state.failOpen) throw new Error('views down');
        state.views.push({ trigger_id: params.trigger_id, view: params.view });
        return { ok: true };
      },
    },
  };
  return { client, state };
}

class FakeTimers {
  private nextId = 1;
  private entries: { id: number; callback: () => void; cancelled: boolean }[] = [];

  schedule = (callback: () => void, _delayMs: number): TimerHandle => {
    const id = this.nextId;
    this.nextId += 1;
    this.entries.push({ id, callback, cancelled: false });
    return id as unknown as TimerHandle;
  };

  cancel = (handle: TimerHandle): void => {
    const id = handle as unknown as number;
    const entry = this.entries.find((candidate) => candidate.id === id);
    if (entry) entry.cancelled = true;
  };

  fireAll(): void {
    const entries = this.entries.splice(0);
    for (const entry of entries) {
      if (!entry.cancelled) entry.callback();
    }
  }

  get activeCount(): number {
    return this.entries.filter((entry) => !entry.cancelled).length;
  }
}

function makeClock(start = 1_700_000_000_000) {
  let value = start;
  return {
    now: () => value,
    advance: (ms: number) => {
      value += ms;
    },
  };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await Promise.resolve();
  }
}

function makeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    runId: 'run-1',
    userId: 'U-requester',
    teamId: 'T-1',
    channelId: 'C-1',
    threadTs: '111.000',
    messageTs: '111.000',
    isDm: false,
    scheduled: false,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function makeApprovalRequest(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    title: 'Post a message',
    server: 'slack',
    tool: 'chat_postMessage',
    args: { channel: 'C-2', text: 'hello' },
    ...overrides,
  };
}

function findButtons(blocks: SlackTypes.KnownBlock[]): SlackTypes.Button[] {
  const actions = blocks.find((block): block is SlackTypes.ActionsBlock => block.type === 'actions');
  if (!actions) return [];
  return actions.elements.filter((element): element is SlackTypes.Button => element.type === 'button');
}

function approvalIdFromPost(post: PostedMessage): string {
  const button = findButtons(post.blocks)[0];
  if (!button || typeof button.value !== 'string') throw new Error('approval button missing');
  return button.value;
}

function approvalActionBody(
  actionId: string,
  id: string,
  messageTs: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'block_actions',
    team_id: 'T-1',
    user: { id: 'U-requester' },
    channel: { id: 'C-1' },
    message: { ts: messageTs },
    action: { action_id: actionId, value: id },
    ...overrides,
  };
}

function sectionTexts(blocks: SlackTypes.KnownBlock[]): string[] {
  const texts: string[] = [];
  for (const block of blocks) {
    if (block.type === 'section' && block.text?.type === 'mrkdwn') texts.push(block.text.text);
  }
  return texts;
}

function makeAskUserInput() {
  return {
    questions: [
      { question: 'Which environment?', options: ['staging', 'production'], allowFreeText: true },
      { question: 'Which services?', options: ['api', 'worker', 'db'], multiSelect: true },
    ],
  };
}

function makeAskUserClickBody(
  requestId: string,
  messageTs: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'block_actions',
    team_id: 'T-1',
    user: { id: 'U-requester' },
    channel: { id: 'C-1' },
    message: { ts: messageTs },
    trigger_id: 'trigger-1',
    action: { action_id: ASK_USER_ACTION_ID, value: requestId },
    ...overrides,
  };
}

function makeViewSubmissionBody(
  view: SlackTypes.View,
  values: Record<string, Record<string, unknown>>,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'view_submission',
    team: { id: 'T-1' },
    user: { id: 'U-requester' },
    view: { ...view, state: { values } },
    ...overrides,
  };
}

function makeValidAskValues(): Record<string, Record<string, unknown>> {
  return {
    ask_q_0_options: {
      ask_q_0_options: { type: 'radio_buttons', selected_option: { value: '1' } },
    },
    ask_q_0_text: {
      ask_q_0_text_input: { type: 'plain_text_input', value: '  canary  ' },
    },
    ask_q_1_options: {
      ask_q_1_options: {
        type: 'checkboxes',
        selected_options: [{ value: '2' }, { value: '0' }],
      },
    },
  };
}

describe('ApprovalRegistry', () => {
  test('posts arguments in full and approves once for the requester', async () => {
    const { client, state } = makeSlackFake();
    const clock = makeClock();
    const timers = new FakeTimers();
    const registry = createApprovalRegistry({
      client,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
    });
    const ctx = makeCtx();
    const request = makeApprovalRequest();

    const pending = registry.requestApproval(request, ctx);
    await flush();
    expect(state.posts).toHaveLength(1);
    const post = state.posts[0]!;
    expect(post.channel).toBe('C-1');
    expect(post.thread_ts).toBe('111.000');
    expect(post.blocks.length).toBeLessThanOrEqual(50);
    const argumentText = sectionTexts(post.blocks).join('\n');
    expect(argumentText).toContain('"channel": "C-2"');
    expect(argumentText).toContain('"text": "hello"');
    expect(findButtons(post.blocks).map((button) => button.action_id)).toEqual([
      APPROVAL_ACTION_IDS.approve,
      APPROVAL_ACTION_IDS.cancel,
    ]);

    const id = approvalIdFromPost(post);
    const outcome = await registry.handleAction(
      approvalActionBody(APPROVAL_ACTION_IDS.approve, id, post.ts),
    );
    expect(outcome).toEqual({ status: 'approved', id, via: 'approve' });
    expect(await pending).toEqual({ approved: true, via: 'approve' });
    expect(state.updates).toHaveLength(1);
    expect(state.updates[0]?.ts).toBe(post.ts);

    const duplicate = await registry.handleAction(
      approvalActionBody(APPROVAL_ACTION_IDS.approve, id, post.ts),
    );
    expect(duplicate.status).toBe('denied');
    if (duplicate.status === 'denied') expect(duplicate.reason).toBe('already_resolved');
    expect(state.updates).toHaveLength(1);
  });

  test('rejects wrong user, channel, message and team without consuming the approval', async () => {
    const { client, state } = makeSlackFake();
    const clock = makeClock();
    const timers = new FakeTimers();
    const registry = createApprovalRegistry({
      client,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
    });
    const pending = registry.requestApproval(makeApprovalRequest(), makeCtx());
    await flush();
    const post = state.posts[0]!;
    const id = approvalIdFromPost(post);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    const wrongUser = await registry.handleAction(
      approvalActionBody(APPROVAL_ACTION_IDS.approve, id, post.ts, {
        user: { id: 'U-other' },
      }),
    );
    expect(wrongUser.status).toBe('denied');
    if (wrongUser.status === 'denied') expect(wrongUser.reason).toBe('unauthorized');

    const wrongChannel = await registry.handleAction(
      approvalActionBody(APPROVAL_ACTION_IDS.approve, id, post.ts, {
        channel: { id: 'C-other' },
      }),
    );
    expect(wrongChannel.status).toBe('denied');
    if (wrongChannel.status === 'denied') expect(wrongChannel.reason).toBe('wrong_channel');

    const wrongMessage = await registry.handleAction(
      approvalActionBody(APPROVAL_ACTION_IDS.approve, id, '999.999'),
    );
    expect(wrongMessage.status).toBe('denied');
    if (wrongMessage.status === 'denied') expect(wrongMessage.reason).toBe('wrong_message');

    const wrongTeam = await registry.handleAction(
      approvalActionBody(APPROVAL_ACTION_IDS.approve, id, post.ts, { team_id: 'T-other' }),
    );
    expect(wrongTeam.status).toBe('denied');
    if (wrongTeam.status === 'denied') expect(wrongTeam.reason).toBe('wrong_team');

    await flush();
    expect(settled).toBe(false);

    const approved = await registry.handleAction(
      approvalActionBody(APPROVAL_ACTION_IDS.approve, id, post.ts),
    );
    expect(approved.status).toBe('approved');
    expect(await pending).toEqual({ approved: true, via: 'approve' });
  });

  test('cancels without approving and refuses a second click', async () => {
    const { client, state } = makeSlackFake();
    const clock = makeClock();
    const timers = new FakeTimers();
    const registry = createApprovalRegistry({
      client,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
    });
    const pending = registry.requestApproval(makeApprovalRequest(), makeCtx());
    await flush();
    const post = state.posts[0]!;
    const id = approvalIdFromPost(post);

    const outcome = await registry.handleAction(
      approvalActionBody(APPROVAL_ACTION_IDS.cancel, id, post.ts),
    );
    expect(outcome.status).toBe('denied');
    if (outcome.status === 'denied') expect(outcome.reason).toBe('cancelled');
    const result = await pending;
    expect(result.approved).toBe(false);
    if (!result.approved) expect(result.reason).toBe('cancelled');

    const second = await registry.handleAction(
      approvalActionBody(APPROVAL_ACTION_IDS.approve, id, post.ts),
    );
    expect(second.status).toBe('denied');
    if (second.status === 'denied') expect(second.reason).toBe('already_resolved');
  });

  test('offers Always allow only when configured and runs its callback once', async () => {
    const plain = makeSlackFake();
    const clock = makeClock();
    const timers = new FakeTimers();
    const plainRegistry = createApprovalRegistry({
      client: plain.client,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
    });
    const plainPending = plainRegistry.requestApproval(makeApprovalRequest(), makeCtx());
    await flush();
    const plainPost = plain.state.posts[0]!;
    expect(findButtons(plainPost.blocks).map((button) => button.action_id)).toEqual([
      APPROVAL_ACTION_IDS.approve,
      APPROVAL_ACTION_IDS.cancel,
    ]);
    const forged = await plainRegistry.handleAction(
      approvalActionBody(
        APPROVAL_ACTION_IDS.always,
        approvalIdFromPost(plainPost),
        plainPost.ts,
      ),
    );
    expect(forged.status).toBe('denied');
    if (forged.status === 'denied') expect(forged.reason).toBe('always_allow_unavailable');
    await plainRegistry.handleAction(
      approvalActionBody(
        APPROVAL_ACTION_IDS.cancel,
        approvalIdFromPost(plainPost),
        plainPost.ts,
      ),
    );
    expect((await plainPending).approved).toBe(false);

    const fake = makeSlackFake();
    const alwaysCalls: { request: ApprovalRequest; ctx: ToolContext }[] = [];
    const registry = createApprovalRegistry({
      client: fake.client,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
      onAlwaysAllow: async (request, ctx) => {
        alwaysCalls.push({ request, ctx });
      },
    });
    const ctx = makeCtx();
    const request = makeApprovalRequest();
    const pending = registry.requestApproval(request, ctx);
    await flush();
    const post = fake.state.posts[0]!;
    expect(findButtons(post.blocks).map((button) => button.action_id)).toContain(
      APPROVAL_ACTION_IDS.always,
    );
    const id = approvalIdFromPost(post);
    const outcome = await registry.handleAction(
      approvalActionBody(APPROVAL_ACTION_IDS.always, id, post.ts),
    );
    expect(outcome).toEqual({ status: 'approved', id, via: 'always_allow' });
    expect(await pending).toEqual({ approved: true, via: 'always_allow' });
    expect(alwaysCalls).toHaveLength(1);
    expect(alwaysCalls[0]?.request).toBe(request);
    expect(alwaysCalls[0]?.ctx).toBe(ctx);
  });

  test('expires after five minutes and ignores timers for decided approvals', async () => {
    const { client, state } = makeSlackFake();
    const clock = makeClock();
    const timers = new FakeTimers();
    const registry = createApprovalRegistry({
      client,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
    });

    const pending = registry.requestApproval(makeApprovalRequest(), makeCtx());
    await flush();
    const post = state.posts[0]!;
    const id = approvalIdFromPost(post);
    clock.advance(APPROVAL_EXPIRY_MS);
    timers.fireAll();
    const expired = await pending;
    expect(expired.approved).toBe(false);
    if (!expired.approved) expect(expired.reason).toBe('expired');
    expect(state.updates).toHaveLength(1);

    const lateClick = await registry.handleAction(
      approvalActionBody(APPROVAL_ACTION_IDS.approve, id, post.ts),
    );
    expect(lateClick.status).toBe('denied');
    if (lateClick.status === 'denied') expect(lateClick.reason).toBe('expired');

    const approvedPending = registry.requestApproval(makeApprovalRequest(), makeCtx());
    await flush();
    const secondPost = state.posts[1]!;
    const secondId = approvalIdFromPost(secondPost);
    expect(timers.activeCount).toBe(1);
    await registry.handleAction(
      approvalActionBody(APPROVAL_ACTION_IDS.approve, secondId, secondPost.ts),
    );
    expect(await approvedPending).toEqual({ approved: true, via: 'approve' });
    expect(timers.activeCount).toBe(0);
    const updatesBeforeFire = state.updates.length;
    clock.advance(APPROVAL_EXPIRY_MS);
    timers.fireAll();
    expect(state.updates).toHaveLength(updatesBeforeFire);
  });

  test('cancels a pending approval when the run aborts', async () => {
    const { client, state } = makeSlackFake();
    const clock = makeClock();
    const timers = new FakeTimers();
    const registry = createApprovalRegistry({
      client,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
    });
    const controller = new AbortController();
    const pending = registry.requestApproval(
      makeApprovalRequest(),
      makeCtx({ signal: controller.signal }),
    );
    await flush();
    const post = state.posts[0]!;
    const id = approvalIdFromPost(post);

    controller.abort();
    const result = await pending;
    expect(result.approved).toBe(false);
    if (!result.approved) expect(result.reason).toBe('aborted');
    expect(state.updates).toHaveLength(1);
    const click = await registry.handleAction(
      approvalActionBody(APPROVAL_ACTION_IDS.approve, id, post.ts),
    );
    expect(click.status).toBe('denied');
    if (click.status === 'denied') expect(click.reason).toBe('already_resolved');

    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    const postsBefore = state.posts.length;
    const early = await registry.requestApproval(
      makeApprovalRequest(),
      makeCtx({ signal: alreadyAborted.signal }),
    );
    expect(early.approved).toBe(false);
    if (!early.approved) expect(early.reason).toBe('aborted');
    expect(state.posts).toHaveLength(postsBefore);
  });

  test('resolves denied when posting the card fails', async () => {
    const { client, state } = makeSlackFake();
    const clock = makeClock();
    const timers = new FakeTimers();
    const registry = createApprovalRegistry({
      client,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
    });

    state.failPost = true;
    const rejected = await registry.requestApproval(makeApprovalRequest(), makeCtx());
    expect(rejected.approved).toBe(false);
    if (!rejected.approved) expect(rejected.reason).toBe('post_failed');

    state.failPost = false;
    state.postOkFalse = true;
    const notOk = await registry.requestApproval(makeApprovalRequest(), makeCtx());
    expect(notOk.approved).toBe(false);
    if (!notOk.approved) expect(notOk.reason).toBe('post_failed');
    expect(state.posts).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
  });

  test('refuses arguments that appear to contain a secret without leaking the value', async () => {
    const { client, state } = makeSlackFake();
    const clock = makeClock();
    const timers = new FakeTimers();
    const registry = createApprovalRegistry({
      client,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
    });
    const secret = 'super-secret-token-value-123';
    const byKey = await registry.requestApproval(
      makeApprovalRequest({ args: { token: secret } }),
      makeCtx(),
    );
    expect(byKey.approved).toBe(false);
    if (!byKey.approved) {
      expect(byKey.reason).toBe('secret_arguments');
      expect(byKey.message).toContain('appear to contain a secret');
    }
    expect(JSON.stringify(byKey)).not.toContain(secret);

    const byValue = await registry.requestApproval(
      makeApprovalRequest({ args: { note: `header: Bearer ${secret}` } }),
      makeCtx(),
    );
    expect(byValue.approved).toBe(false);
    if (!byValue.approved) expect(byValue.reason).toBe('secret_arguments');
    expect(JSON.stringify(byValue)).not.toContain(secret);
    expect(state.posts).toHaveLength(0);
  });

  test('refuses shared credential formats in arguments and shows a read-only claim as unverified', async () => {
    const { client, state } = makeSlackFake();
    const clock = makeClock();
    const timers = new FakeTimers();
    const registry = createApprovalRegistry({
      client,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
    });
    const samples = [
      'AKIAIOSFODNN7EXAMPLE',
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
      'https://user:pass@example.com/path',
      'https://example.com/?api_key=SECRET123',
    ];
    for (const sample of samples) {
      const outcome = await registry.requestApproval(
        makeApprovalRequest({ args: { note: sample } }),
        makeCtx(),
      );
      expect(outcome.approved).toBe(false);
      if (!outcome.approved) expect(outcome.reason).toBe('secret_arguments');
    }
    expect(state.posts).toHaveLength(0);

    const pending = registry.requestApproval(
      makeApprovalRequest({ readOnlyHint: true }),
      makeCtx(),
    );
    await flush();
    expect(state.posts).toHaveLength(1);
    const cardText = state.posts[0]!.blocks.map((block) =>
      block.type === 'section' && block.text && 'text' in block.text ? block.text.text : '',
    ).join('\n');
    expect(cardText).toContain('Server claims this tool is read-only (unverified).');
    const id = approvalIdFromPost(state.posts[0]!);
    await registry.handleAction(
      approvalActionBody(APPROVAL_ACTION_IDS.cancel, id, state.posts[0]!.ts),
    );
    const result = await pending;
    expect(result.approved).toBe(false);
    if (!result.approved) expect(result.reason).toBe('cancelled');
  });

  test('shows long arguments across full sections, neutralises mentions, and refuses oversized arguments', async () => {
    const { client, state } = makeSlackFake();
    const clock = makeClock();
    const timers = new FakeTimers();
    const registry = createApprovalRegistry({
      client,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
    });

    const longText = `<@U-other> <!channel> & ${'x'.repeat(5000)}`;
    const pending = registry.requestApproval(
      makeApprovalRequest({ args: { text: longText } }),
      makeCtx(),
    );
    await flush();
    expect(state.posts).toHaveLength(1);
    const post = state.posts[0]!;
    expect(post.blocks.length).toBeLessThanOrEqual(50);
    const argSections = sectionTexts(post.blocks).slice(1);
    expect(argSections.length).toBeGreaterThanOrEqual(2);
    expect(argSections[0]?.startsWith('*Arguments*')).toBe(true);
    for (const text of sectionTexts(post.blocks)) {
      expect(text.length).toBeLessThanOrEqual(3000);
    }
    const joined = argSections.join('');
    expect(joined).toContain('x'.repeat(5000));
    expect(joined).toContain('&lt;!channel&gt;');
    expect(joined).toContain('&amp;');
    expect(joined).not.toContain('<!channel>');
    const id = approvalIdFromPost(post);
    await registry.handleAction(
      approvalActionBody(APPROVAL_ACTION_IDS.cancel, id, post.ts),
    );
    await pending;

    const oversized = await registry.requestApproval(
      makeApprovalRequest({ args: { blob: 'y'.repeat(200_000) } }),
      makeCtx(),
    );
    expect(oversized.approved).toBe(false);
    if (!oversized.approved) expect(oversized.reason).toBe('arguments_too_large');
    expect(state.posts).toHaveLength(1);

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const unserializable = await registry.requestApproval(
      makeApprovalRequest({ args: circular }),
      makeCtx(),
    );
    expect(unserializable.approved).toBe(false);
    if (!unserializable.approved) expect(unserializable.reason).toBe('unserializable_arguments');
  });

  test('fails closed on malformed or unknown actions', async () => {
    const { client, state } = makeSlackFake();
    const clock = makeClock();
    const timers = new FakeTimers();
    const registry = createApprovalRegistry({
      client,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
    });
    const pending = registry.requestApproval(makeApprovalRequest(), makeCtx());
    await flush();
    const post = state.posts[0]!;
    const id = approvalIdFromPost(post);

    const unknown = await registry.handleAction(approvalActionBody('other_action', id, post.ts));
    expect(unknown.status).toBe('denied');
    if (unknown.status === 'denied') expect(unknown.reason).toBe('unknown_action');

    const malformed = await registry.handleAction({ type: 'block_actions' });
    expect(malformed.status).toBe('denied');

    const unknownId = await registry.handleAction(
      approvalActionBody(APPROVAL_ACTION_IDS.approve, 'missing-id', post.ts),
    );
    expect(unknownId.status).toBe('denied');
    if (unknownId.status === 'denied') expect(unknownId.reason).toBe('unknown_approval');

    const approved = await registry.handleAction(
      approvalActionBody(APPROVAL_ACTION_IDS.approve, id, post.ts),
    );
    expect(approved.status).toBe('approved');
    expect((await pending).approved).toBe(true);
  });
});

describe('ask_user', () => {
  test('posts a card, opens a modal for the requester and resolves submitted answers', async () => {
    const { client, state } = makeSlackFake();
    const clock = makeClock();
    const timers = new FakeTimers();
    const service = createAskUserService({
      client,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
    });
    expect(service.tool.name).toBe('ask_user');

    const resultPromise = service.tool.run(makeAskUserInput(), makeCtx());
    await flush();
    expect(state.posts).toHaveLength(1);
    const post = state.posts[0]!;
    const button = findButtons(post.blocks)[0];
    expect(button?.action_id).toBe(ASK_USER_ACTION_ID);
    expect(typeof button?.value).toBe('string');
    const requestId = button!.value!;

    const opened = await service.handleAction(makeAskUserClickBody(requestId, post.ts));
    expect(opened).toEqual({ status: 'opened' });
    expect(state.views).toHaveLength(1);
    const modal = state.views[0]!.view;
    expect(modal.type).toBe('modal');
    if (modal.type !== 'modal') throw new Error('expected modal');
    expect(modal.callback_id).toBe(ASK_USER_CALLBACK_ID);
    expect(modal.private_metadata).toBe(requestId);
    expect(modal.blocks.length).toBeLessThanOrEqual(100);
    const inputBlocks = modal.blocks.filter(
      (block): block is SlackTypes.InputBlock => block.type === 'input',
    );
    expect(inputBlocks).toHaveLength(3);
    expect(inputBlocks[0]?.element.type).toBe('radio_buttons');
    expect(inputBlocks[1]?.element.type).toBe('plain_text_input');
    expect(inputBlocks[2]?.element.type).toBe('checkboxes');

    const submitted = await service.handleViewSubmission(
      makeViewSubmissionBody(modal, makeValidAskValues()),
    );
    expect(submitted.status).toBe('answered');
    if (submitted.status !== 'answered') throw new Error('expected answered');
    expect(submitted.response).toEqual({ response_action: 'clear' });
    expect(submitted.answers).toEqual([
      {
        question: 'Which environment?',
        selectedOptions: ['production'],
        freeText: 'canary',
      },
      {
        question: 'Which services?',
        selectedOptions: ['api', 'db'],
      },
    ]);

    const result = await resultPromise;
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.text)).toEqual({ answers: submitted.answers });
    expect(state.updates).toHaveLength(1);
    expect(state.updates[0]?.ts).toBe(post.ts);

    const stale = await service.handleViewSubmission(
      makeViewSubmissionBody(modal, makeValidAskValues()),
    );
    expect(stale.status).toBe('rejected');
    if (stale.status === 'rejected') {
      expect(stale.reason).toBe('already_resolved');
      expect(stale.response).toEqual({ response_action: 'clear' });
    }
  });

  test('accepts Slack null for blank optional free text and does not wait for card updates', async () => {
    const { client, state } = makeSlackFake();
    const clock = makeClock();
    const timers = new FakeTimers();
    const service = createAskUserService({
      client,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
    });
    const resultPromise = service.tool.run(makeAskUserInput(), makeCtx());
    await flush();
    const post = state.posts[0]!;
    const requestId = findButtons(post.blocks)[0]!.value!;
    await service.handleAction(makeAskUserClickBody(requestId, post.ts));
    const modal = state.views[0]!.view;

    const values = makeValidAskValues();
    values.ask_q_0_text = {
      ask_q_0_text_input: { type: 'plain_text_input', value: null },
    };
    const submitted = await service.handleViewSubmission(
      makeViewSubmissionBody(modal, values),
    );
    expect(submitted.status).toBe('answered');
    if (submitted.status !== 'answered') throw new Error('expected answered');
    expect(submitted.answers[0]).toEqual({
      question: 'Which environment?',
      selectedOptions: ['production'],
    });
    expect((await resultPromise).isError).toBeUndefined();
    expect(state.updates).toHaveLength(1);
  });

  test('does not await slow Slack card updates before returning a submission result', async () => {
    const { client, state } = makeSlackFake();
    const clock = makeClock();
    const timers = new FakeTimers();
    const never = Promise.withResolvers<{ ok: boolean }>();
    const slowClient: AskUserSlackClient = {
      ...client,
      chat: {
        ...client.chat,
        update: () => never.promise,
      },
    };
    const service = createAskUserService({
      client: slowClient,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
    });
    const resultPromise = service.tool.run(makeAskUserInput(), makeCtx());
    await flush();
    const post = state.posts[0]!;
    const requestId = findButtons(post.blocks)[0]!.value!;
    await service.handleAction(makeAskUserClickBody(requestId, post.ts));
    const modal = state.views[0]!.view;

    const submitted = await service.handleViewSubmission(
      makeViewSubmissionBody(modal, makeValidAskValues()),
    );
    expect(submitted.status).toBe('answered');
    expect((await resultPromise).isError).toBeUndefined();
    never.resolve({ ok: true });
  });

  test('rejects wrong user for both the button and modal submission without consuming it', async () => {
    const { client, state } = makeSlackFake();
    const clock = makeClock();
    const timers = new FakeTimers();
    const service = createAskUserService({
      client,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
    });
    const resultPromise = service.tool.run(makeAskUserInput(), makeCtx());
    await flush();
    const post = state.posts[0]!;
    const requestId = findButtons(post.blocks)[0]!.value!;
    let settled = false;
    void resultPromise.then(() => {
      settled = true;
    });

    const wrongClick = await service.handleAction(
      makeAskUserClickBody(requestId, post.ts, { user: { id: 'U-other' } }),
    );
    expect(wrongClick.status).toBe('denied');
    if (wrongClick.status === 'denied') expect(wrongClick.reason).toBe('unauthorized');
    expect(state.views).toHaveLength(0);

    const wrongChannel = await service.handleAction(
      makeAskUserClickBody(requestId, post.ts, { channel: { id: 'C-other' } }),
    );
    expect(wrongChannel.status).toBe('denied');
    if (wrongChannel.status === 'denied') expect(wrongChannel.reason).toBe('wrong_channel');

    const opened = await service.handleAction(makeAskUserClickBody(requestId, post.ts));
    expect(opened).toEqual({ status: 'opened' });
    const modal = state.views[0]!.view;

    const wrongSubmission = await service.handleViewSubmission(
      makeViewSubmissionBody(modal, makeValidAskValues(), { user: { id: 'U-other' } }),
    );
    expect(wrongSubmission.status).toBe('rejected');
    if (wrongSubmission.status === 'rejected') {
      expect(wrongSubmission.reason).toBe('unauthorized');
    }
    await flush();
    expect(settled).toBe(false);

    const rightSubmission = await service.handleViewSubmission(
      makeViewSubmissionBody(modal, makeValidAskValues()),
    );
    expect(rightSubmission.status).toBe('answered');
    expect((await resultPromise).isError).toBeUndefined();
  });

  test('expires after ten minutes and rejects a stale modal submission', async () => {
    const { client, state } = makeSlackFake();
    const clock = makeClock();
    const timers = new FakeTimers();
    const service = createAskUserService({
      client,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
    });
    const resultPromise = service.tool.run(makeAskUserInput(), makeCtx());
    await flush();
    const post = state.posts[0]!;
    const requestId = findButtons(post.blocks)[0]!.value!;
    const opened = await service.handleAction(makeAskUserClickBody(requestId, post.ts));
    expect(opened.status).toBe('opened');
    const modal = state.views[0]!.view;

    clock.advance(ASK_USER_EXPIRY_MS);
    timers.fireAll();
    const result = await resultPromise;
    expect(result.isError).toBe(true);
    expect(state.updates).toHaveLength(1);

    const stale = await service.handleViewSubmission(
      makeViewSubmissionBody(modal, makeValidAskValues()),
    );
    expect(stale.status).toBe('rejected');
    if (stale.status === 'rejected') {
      expect(stale.reason).toBe('expired');
      expect(stale.response).toEqual({ response_action: 'clear' });
    }

    const lateClick = await service.handleAction(makeAskUserClickBody(requestId, post.ts));
    expect(lateClick.status).toBe('denied');
    if (lateClick.status === 'denied') expect(lateClick.reason).toBe('expired');
  });

  test('reports missing answers in the modal and accepts a later valid submission', async () => {
    const { client, state } = makeSlackFake();
    const clock = makeClock();
    const timers = new FakeTimers();
    const service = createAskUserService({
      client,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
    });
    const resultPromise = service.tool.run(makeAskUserInput(), makeCtx());
    await flush();
    const post = state.posts[0]!;
    const requestId = findButtons(post.blocks)[0]!.value!;
    await service.handleAction(makeAskUserClickBody(requestId, post.ts));
    const modal = state.views[0]!.view;

    const missing = await service.handleViewSubmission(makeViewSubmissionBody(modal, {}));
    expect(missing.status).toBe('rejected');
    if (missing.status === 'rejected') {
      expect(missing.reason).toBe('invalid_answers');
      expect(missing.response).toEqual({
        response_action: 'errors',
        errors: {
          ask_q_0_options: 'Choose at least one option or enter some text.',
          ask_q_1_options: 'Choose an option.',
        },
      });
    }

    const invalidOption = await service.handleViewSubmission(
      makeViewSubmissionBody(modal, {
        ask_q_0_options: {
          ask_q_0_options: { selected_option: { value: '9' } },
        },
        ask_q_1_options: {
          ask_q_1_options: { selected_options: [{ value: '0' }] },
        },
      }),
    );
    expect(invalidOption.status).toBe('rejected');

    // Free text alone is enough when a question allows it.
    const freeTextOnly = await service.handleViewSubmission(
      makeViewSubmissionBody(modal, {
        ask_q_0_text: { ask_q_0_text_input: { value: 'staging only' } },
        ask_q_1_options: { ask_q_1_options: { selected_option: { value: '1' } } },
      }),
    );
    expect(freeTextOnly.status).toBe('answered');
    const result = await resultPromise;
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.text)).toEqual({
      answers: [
        { question: 'Which environment?', selectedOptions: [], freeText: 'staging only' },
        { question: 'Which services?', selectedOptions: ['worker'] },
      ],
    });
  });

  test('is unavailable in scheduled runs and does not call Slack', async () => {
    const { client, state } = makeSlackFake();
    const clock = makeClock();
    const timers = new FakeTimers();
    const service = createAskUserService({
      client,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
    });
    const result = await service.tool.run(makeAskUserInput(), makeCtx({ scheduled: true }));
    expect(result.isError).toBe(true);
    expect(state.posts).toHaveLength(0);
    expect(state.views).toHaveLength(0);
  });

  test('handles abort, posting failure and views.open failure', async () => {
    const { client, state } = makeSlackFake();
    const clock = makeClock();
    const timers = new FakeTimers();
    const service = createAskUserService({
      client,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
    });

    const controller = new AbortController();
    const abortedPromise = service.tool.run(
      makeAskUserInput(),
      makeCtx({ signal: controller.signal }),
    );
    await flush();
    const post = state.posts[0]!;
    const requestId = findButtons(post.blocks)[0]!.value!;
    controller.abort();
    const aborted = await abortedPromise;
    expect(aborted.isError).toBe(true);
    expect(timers.activeCount).toBe(0);

    state.failPost = true;
    const failedPost = await service.tool.run(makeAskUserInput(), makeCtx());
    expect(failedPost.isError).toBe(true);
    state.failPost = false;

    const retryPromise = service.tool.run(makeAskUserInput(), makeCtx());
    await flush();
    const retryPost = state.posts[1]!;
    const retryId = findButtons(retryPost.blocks)[0]!.value!;
    state.failOpen = true;
    const openFailed = await service.handleAction(makeAskUserClickBody(retryId, retryPost.ts));
    expect(openFailed.status).toBe('denied');
    if (openFailed.status === 'denied') expect(openFailed.reason).toBe('views_open_failed');
    state.failOpen = false;
    const reopened = await service.handleAction(makeAskUserClickBody(retryId, retryPost.ts));
    expect(reopened.status).toBe('opened');
    const modal = state.views[0]!.view;
    const answered = await service.handleViewSubmission(
      makeViewSubmissionBody(modal, makeValidAskValues()),
    );
    expect(answered.status).toBe('answered');
    expect((await retryPromise).isError).toBeUndefined();
    expect(requestId).not.toBe(retryId);
  });

  test('enforces question and option limits from the tool schema', async () => {
    const { client, state } = makeSlackFake();
    const clock = makeClock();
    const timers = new FakeTimers();
    const service = createAskUserService({
      client,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
    });
    const tooManyQuestions = await service.tool.run(
      {
        questions: [
          { question: 'Q1', options: ['a', 'b'] },
          { question: 'Q2', options: ['a', 'b'] },
          { question: 'Q3', options: ['a', 'b'] },
          { question: 'Q4', options: ['a', 'b'] },
          { question: 'Q5', options: ['a', 'b'] },
        ],
      },
      makeCtx(),
    );
    expect(tooManyQuestions.isError).toBe(true);
    const tooFewOptions = await service.tool.run(
      { questions: [{ question: 'Q1', options: ['only'] }] },
      makeCtx(),
    );
    expect(tooFewOptions.isError).toBe(true);
    const tooManyOptions = await service.tool.run(
      { questions: [{ question: 'Q1', options: ['a', 'b', 'c', 'd', 'e'] }] },
      makeCtx(),
    );
    expect(tooManyOptions.isError).toBe(true);
    expect(state.posts).toHaveLength(0);
  });

  test('neutralises mention syntax in modal labels and option text', async () => {
    const { client, state } = makeSlackFake();
    const clock = makeClock();
    const timers = new FakeTimers();
    const service = createAskUserService({
      client,
      now: clock.now,
      scheduleTimeout: timers.schedule,
      cancelTimeout: timers.cancel,
    });
    const resultPromise = service.tool.run(
      {
        questions: [
          {
            question: 'Notify <!channel> and <!subteam^S123|@ops>?',
            options: ['<!here>', '<!everyone>'],
          },
        ],
      },
      makeCtx(),
    );
    await flush();
    const post = state.posts[0]!;
    const requestId = findButtons(post.blocks)[0]!.value!;
    await service.handleAction(makeAskUserClickBody(requestId, post.ts));
    const modal = state.views[0]!.view;
    if (modal.type !== 'modal') throw new Error('expected modal');
    expect(JSON.stringify(modal)).not.toContain('<!channel>');
    expect(JSON.stringify(modal)).not.toContain('<!here>');
    expect(JSON.stringify(modal)).not.toContain('<!everyone>');
    expect(JSON.stringify(modal)).not.toContain('<!subteam');
    await service.handleViewSubmission(
      makeViewSubmissionBody(modal, {
        ask_q_0_options: { ask_q_0_options: { selected_option: { value: '0' } } },
      }),
    );
    await resultPromise;
  });
});
