import { describe, expect, test } from 'bun:test';
import { basename, join } from 'node:path';
import type { ApprovalRequest, ToolContext, ToolDef, ToolResult } from '../src/contracts';
import {
  createAccessController,
  type SlackApi,
  type SlackApiResponse,
  type SlackChannelRecord,
  type SlackMessageRecord,
  type SlackUserRecord,
} from '../src/slack/access';
import {
  createSlackTools,
  neutraliseMentions,
  resolveWorkspacePath,
  splitSlackText,
  type WorkspaceFs,
} from '../src/slack/tools';
import {
  createAttachmentDownloader,
  detectFileType,
  isAllowedSlackFileUrl,
  type SlackAttachmentFile,
} from '../src/attachments';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF_BYTES = new TextEncoder().encode('GIF89a\x01\x00\x01\x00');
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);
const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n');

function verifiedUser(overrides: Partial<SlackUserRecord> = {}): SlackUserRecord {
  return {
    id: 'U1',
    team_id: 'T1',
    deleted: false,
    is_bot: false,
    is_app_user: false,
    is_restricted: false,
    is_ultra_restricted: false,
    profile: { display_name: 'Alice', title: 'Engineer', tz: 'UTC' },
    ...overrides,
  };
}

function channelRecord(id: string, overrides: Partial<SlackChannelRecord> = {}): SlackChannelRecord {
  return {
    id,
    name: id === 'C1' ? 'general' : `chan-${id.toLowerCase()}`,
    is_channel: true,
    is_private: false,
    is_im: false,
    is_mpim: false,
    is_group: false,
    is_archived: false,
    is_member: true,
    ...overrides,
  };
}

class FakeSlack {
  readonly calls: Array<{ method: string; args: unknown }> = [];
  usersInfo: (args: { user: string }) => Promise<SlackApiResponse<{ user?: SlackUserRecord }>> =
    async (args) => ({ ok: true, user: verifiedUser({ id: args.user }) });

  conversationsInfo: (args: {
    channel: string;
  }) => Promise<SlackApiResponse<{ channel?: SlackChannelRecord }>> = async (args) => ({
    ok: true,
    channel: channelRecord(args.channel),
  });

  conversationsList: (args: {
    limit?: number;
    cursor?: string;
    types?: string;
    exclude_archived?: boolean;
  }) => Promise<SlackApiResponse<{ channels?: SlackChannelRecord[] }>> = async () => ({
    ok: true,
    channels: [],
  });

  conversationsHistory: (args: {
    channel: string;
    limit?: number;
    cursor?: string;
  }) => Promise<SlackApiResponse<{ messages?: SlackMessageRecord[] }>> = async () => ({
    ok: true,
    messages: [],
  });

  conversationsReplies: (args: {
    channel: string;
    ts: string;
    limit?: number;
    cursor?: string;
  }) => Promise<SlackApiResponse<{ messages?: SlackMessageRecord[] }>> = async () => ({
    ok: true,
    messages: [],
  });

  chatPostMessage: (args: {
    channel: string;
    text: string;
    thread_ts?: string;
  }) => Promise<SlackApiResponse<{ ts?: string; channel?: string }>> = async (args) => ({
    ok: true,
    ts: '1700.0002',
    channel: args.channel,
  });

  reactionsAdd: (args: {
    channel: string;
    timestamp: string;
    name: string;
  }) => Promise<SlackApiResponse<Record<string, unknown>>> = async () => ({ ok: true });

  filesUploadV2: (args: {
    channel_id: string;
    file: Buffer;
    filename: string;
  }) => Promise<SlackApiResponse<Record<string, unknown>>> = async () => ({ ok: true });

  readonly client: SlackApi;

  constructor() {
    this.client = {
      users: {
        info: (args) => {
          this.calls.push({ method: 'users.info', args });
          return this.usersInfo(args);
        },
      },
      conversations: {
        info: (args) => {
          this.calls.push({ method: 'conversations.info', args });
          return this.conversationsInfo(args);
        },
        list: (args) => {
          this.calls.push({ method: 'conversations.list', args });
          return this.conversationsList(args);
        },
        history: (args) => {
          this.calls.push({ method: 'conversations.history', args });
          return this.conversationsHistory(args);
        },
        replies: (args) => {
          this.calls.push({ method: 'conversations.replies', args });
          return this.conversationsReplies(args);
        },
      },
      chat: {
        postMessage: (args) => {
          this.calls.push({ method: 'chat.postMessage', args });
          return this.chatPostMessage(args);
        },
      },
      reactions: {
        add: (args) => {
          this.calls.push({ method: 'reactions.add', args });
          return this.reactionsAdd(args);
        },
      },
      files: {
        uploadV2: (args) => {
          this.calls.push({ method: 'files.uploadV2', args });
          return this.filesUploadV2(args);
        },
      },
    };
  }

  callsOf<T = unknown>(method: string): T[] {
    const matches: T[] = [];
    for (const call of this.calls) {
      if (call.method === method) matches.push(call.args as T);
    }
    return matches;
  }
}

function makeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    runId: 'R1',
    userId: 'U1',
    teamId: 'T1',
    channelId: 'C1',
    threadTs: '1700.0001',
    messageTs: '1700.0001',
    isDm: false,
    scheduled: false,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function approvalText(request: ApprovalRequest): string {
  const args = request.args;
  if (
    typeof args === 'object' &&
    args !== null &&
    'text' in args &&
    typeof args.text === 'string'
  ) {
    return args.text;
  }
  throw new Error('approval request has no text');
}

async function runTool(
  tools: ToolDef[],
  name: string,
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResult> {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`missing tool ${name}`);
  return tool.run(input, ctx);
}

function setupTools(options: {
  slack?: FakeSlack;
  approve?: (request: ApprovalRequest) => Promise<boolean>;
  fs?: WorkspaceFs;
  workspaceDir?: (ctx: ToolContext) => string;
  maxSendFileBytes?: number;
} = {}) {
  const slack = options.slack ?? new FakeSlack();
  const approvals: ApprovalRequest[] = [];
  const sleeps: number[] = [];
  const approve =
    options.approve ??
    (async (request: ApprovalRequest) => {
      approvals.push(request);
      return true;
    });
  const defaultFs: WorkspaceFs = {
    lstat: async () => ({ isFile: true, isSymbolicLink: false, size: 4 }),
    realpath: async (path) => path,
    readFile: async () => new Uint8Array([1, 2, 3, 4]),
  };
  const tools = createSlackTools({
    client: slack.client,
    approve,
    workspaceDir: options.workspaceDir ?? (() => '/ws'),
    workspaceFs: options.fs ?? defaultFs,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...(options.maxSendFileBytes === undefined
      ? {}
      : { maxSendFileBytes: options.maxSendFileBytes }),
  });
  return { slack, tools, approvals, sleeps };
}

function accessFor(slack: FakeSlack) {
  return createAccessController({
    client: slack.client,
    sleep: async () => {},
  });
}

describe('access control', () => {
  test('denies deleted users, bots, wrong-team users and lookup failures', async () => {
    const cases: Array<{
      name: string;
      configure: (slack: FakeSlack) => void;
    }> = [
      {
        name: 'deleted',
        configure: (slack) => {
          slack.usersInfo = async (args) => ({
            ok: true,
            user: verifiedUser({ id: args.user, deleted: true }),
          });
        },
      },
      {
        name: 'bot',
        configure: (slack) => {
          slack.usersInfo = async (args) => ({
            ok: true,
            user: verifiedUser({ id: args.user, is_bot: true }),
          });
        },
      },
      {
        name: 'wrong team',
        configure: (slack) => {
          slack.usersInfo = async (args) => ({
            ok: true,
            user: verifiedUser({ id: args.user, team_id: 'T9' }),
          });
        },
      },
      {
        name: 'missing team',
        configure: (slack) => {
          slack.usersInfo = async (args) => ({
            ok: true,
            user: verifiedUser({ id: args.user, team_id: undefined }),
          });
        },
      },
      {
        name: 'api failure',
        configure: (slack) => {
          slack.usersInfo = async () => ({ ok: false, error: 'user_not_found' });
        },
      },
      {
        name: 'thrown failure',
        configure: (slack) => {
          slack.usersInfo = async () => {
            throw new Error('network down');
          };
        },
      },
    ];

    for (const item of cases) {
      const slack = new FakeSlack();
      item.configure(slack);
      const access = accessFor(slack);
      const decision = await access.checkAccess({
        ctx: makeCtx(),
        channelId: 'C1',
        action: 'read',
      });
      expect(decision.allowed).toBe(false);
      expect(slack.callsOf('conversations.info')).toHaveLength(0);

      const { tools } = setupTools({ slack });
      const result = await runTool(tools, 'read_channel', {}, makeCtx());
      expect(result.isError).toBe(true);
      expect(slack.callsOf('conversations.history')).toHaveLength(0);
    }
  });

  test('guests can only access the current conversation', async () => {
    const slack = new FakeSlack();
    slack.usersInfo = async (args) => ({
      ok: true,
      user: verifiedUser({ id: args.user, is_restricted: true }),
    });
    const access = accessFor(slack);
    const ctx = makeCtx({ channelId: 'C1' });

    const current = await access.checkAccess({ ctx, channelId: 'C1', action: 'read' });
    expect(current.allowed).toBe(true);

    const other = await access.checkAccess({ ctx, channelId: 'C2', action: 'read' });
    expect(other.allowed).toBe(false);
    expect(slack.callsOf('conversations.info')).toHaveLength(1);

    const { tools } = setupTools({ slack });
    const result = await runTool(tools, 'read_channel', { channel_id: 'C2' }, ctx);
    expect(result.isError).toBe(true);
    expect(slack.callsOf('conversations.history')).toHaveLength(0);
  });

  test('private channels, DMs, MPIMs and private groups are denied from another channel', async () => {
    const registries: Record<string, Partial<SlackChannelRecord>> = {
      C2: { is_private: true },
      D2: { is_im: true, is_private: true },
      G2: { is_mpim: true, is_private: true },
      G3: { is_group: true, is_private: true },
    };
    const slack = new FakeSlack();
    slack.conversationsInfo = async (args) => ({
      ok: true,
      channel: channelRecord(args.channel, registries[args.channel] ?? {}),
    });
    const access = accessFor(slack);

    for (const channelId of Object.keys(registries)) {
      const denied = await access.checkAccess({
        ctx: makeCtx({ channelId: 'C1' }),
        channelId,
        action: 'read',
      });
      expect(denied.allowed).toBe(false);

      const writeDenied = await access.checkAccess({
        ctx: makeCtx({ channelId: 'C1' }),
        channelId,
        action: 'write',
      });
      expect(writeDenied.allowed).toBe(false);

      const asCurrent = await access.checkAccess({
        ctx: makeCtx({ channelId }),
        channelId,
        action: 'read',
      });
      expect(asCurrent.allowed).toBe(true);
    }
  });

  test('public channels are accessible from another channel for verified members', async () => {
    const slack = new FakeSlack();
    const access = accessFor(slack);
    const decision = await access.checkAccess({
      ctx: makeCtx({ channelId: 'C1' }),
      channelId: 'C2',
      action: 'read',
    });
    expect(decision.allowed).toBe(true);

    const { tools } = setupTools({ slack });
    const result = await runTool(tools, 'read_channel', { channel_id: 'C2' }, makeCtx());
    expect(result.isError).toBeUndefined();
    expect(slack.callsOf('conversations.history')).toHaveLength(1);
  });

  test('conversation verification failures deny', async () => {
    const slack = new FakeSlack();
    const access = accessFor(slack);

    expect(
      (
        await access.checkAccess({
          ctx: makeCtx(),
          channelId: 'not a channel',
          action: 'read',
        })
      ).allowed,
    ).toBe(false);

    expect(
      (
        await access.checkAccess({
          ctx: makeCtx(),
          channelId: 'C1',
          action: 'read',
          threadTs: 'bad',
        })
      ).allowed,
    ).toBe(false);

    slack.conversationsInfo = async () => ({ ok: false, error: 'channel_not_found' });
    expect(
      (await access.checkAccess({ ctx: makeCtx(), channelId: 'C1', action: 'read' })).allowed,
    ).toBe(false);

    slack.conversationsInfo = async () => {
      throw new Error('slack down');
    };
    expect(
      (await access.checkAccess({ ctx: makeCtx(), channelId: 'C1', action: 'read' })).allowed,
    ).toBe(false);

    slack.conversationsInfo = async (args) => ({
      ok: true,
      channel: channelRecord(`${args.channel}MISMATCH`),
    });
    expect(
      (await access.checkAccess({ ctx: makeCtx(), channelId: 'C1', action: 'read' })).allowed,
    ).toBe(false);
  });

  test('read_thread, send_file and list_channels respect access decisions', async () => {
    const slack = new FakeSlack();
    slack.conversationsInfo = async (args) => ({
      ok: true,
      channel: channelRecord(args.channel, args.channel === 'C2' ? { is_private: true } : {}),
    });
    const { tools } = setupTools({ slack });
    const ctx = makeCtx();

    const thread = await runTool(tools, 'read_thread', { channel_id: 'C2' }, ctx);
    expect(thread.isError).toBe(true);
    expect(slack.callsOf('conversations.replies')).toHaveLength(0);

    const file = await runTool(tools, 'send_file', { path: 'a.txt', channel_id: 'C2' }, ctx);
    expect(file.isError).toBe(true);
    expect(slack.callsOf('files.uploadV2')).toHaveLength(0);

    slack.usersInfo = async (args) => ({
      ok: true,
      user: verifiedUser({ id: args.user, is_ext_shared: true }),
    });
    const list = await runTool(tools, 'list_channels', {}, ctx);
    expect(list.isError).toBeUndefined();
    expect(list.text).toContain('C1');
    expect(slack.callsOf('conversations.list')).toHaveLength(0);
  });
});

describe('Slack tools', () => {
  test('handles 429 retries and pagination when listing channels', async () => {
    const slack = new FakeSlack();
    let listCall = 0;
    slack.conversationsList = async (args) => {
      listCall += 1;
      if (listCall === 1) {
        throw Object.assign(new Error('ratelimited'), { status: 429, retryAfter: 0 });
      }
      if (args.cursor === undefined) {
        return {
          ok: true,
          channels: [channelRecord('C1'), channelRecord('C2')],
          response_metadata: { next_cursor: 'page2' },
        };
      }
      return {
        ok: true,
        channels: [channelRecord('C3')],
        response_metadata: { next_cursor: '' },
      };
    };
    const { tools, sleeps } = setupTools({ slack });
    const result = await runTool(tools, 'list_channels', {}, makeCtx());
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain('C1');
    expect(result.text).toContain('C2');
    expect(result.text).toContain('C3');
    expect(result.text).toContain('Untrusted Slack');
    expect(listCall).toBe(3);
    expect(sleeps).toEqual([0]);
  });

  test('read_channel paginates, retries 429 and sorts messages chronologically', async () => {
    const slack = new FakeSlack();
    let historyCall = 0;
    slack.conversationsHistory = async (args) => {
      historyCall += 1;
      if (historyCall === 1) {
        throw Object.assign(new Error('rate limited'), {
          code: 'slack_webapi_rate_limited_error',
          retryAfter: 0.5,
        });
      }
      if (args.cursor === undefined) {
        return {
          ok: true,
          messages: [{ ts: '1700.0002', user: 'U2', text: 'second' }],
          response_metadata: { next_cursor: 'next' },
        };
      }
      return {
        ok: true,
        messages: [{ ts: '1700.0001', user: 'U1', text: 'first' }],
        response_metadata: { next_cursor: '' },
      };
    };
    const { tools, sleeps } = setupTools({ slack });
    const result = await runTool(tools, 'read_channel', { limit: 2 }, makeCtx());
    expect(result.isError).toBeUndefined();
    expect(result.text.indexOf('first')).toBeLessThan(result.text.indexOf('second'));
    expect(result.text).toContain('Untrusted Slack messages');
    expect(sleeps).toEqual([500]);
  });

  test('get_user returns only display name, title and time zone', async () => {
    const slack = new FakeSlack();
    slack.usersInfo = async (args) => {
      if (args.user === 'U1') return { ok: true, user: verifiedUser({ id: 'U1' }) };
      return {
        ok: true,
        user: verifiedUser({
          id: 'U2',
          team_id: 'T1',
          profile: {
            display_name: 'Bob',
            title: 'Designer',
            tz: 'Europe/Berlin',
            real_name: 'Robert Secret',
            email: 'bob@secret.example',
          },
        }),
      };
    };
    const { tools } = setupTools({ slack });
    const result = await runTool(tools, 'get_user', { user_id: 'U2' }, makeCtx());
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain('display_name: Bob');
    expect(result.text).toContain('title: Designer');
    expect(result.text).toContain('time_zone: Europe/Berlin');
    expect(result.text).not.toContain('bob@secret.example');
    expect(result.text).not.toContain('Robert Secret');
  });

  test('send_message approves exact neutralised text and destination', async () => {
    const slack = new FakeSlack();
    const { tools, approvals } = setupTools({ slack });
    const ctx = makeCtx();
    const rawText = 'Hello <!channel>, <!here>, <!everyone> and <!subteam^S123|@team>';
    const result = await runTool(
      tools,
      'send_message',
      { channel_id: 'C2', thread_ts: '1701.0002', text: rawText },
      ctx,
    );
    expect(result.isError).toBeUndefined();
    expect(approvals).toHaveLength(1);

    const request = approvals[0]!;
    const posted = slack.callsOf<{ channel: string; thread_ts?: string; text: string }>(
      'chat.postMessage',
    )[0]!;
    const approvedText = approvalText(request);
    expect(request.args).toMatchObject({
      channel_id: 'C2',
      thread_ts: '1701.0002',
    });
    expect(approvedText).toBe(posted.text);
    expect(approvedText).not.toContain('<!channel>');
    expect(approvedText).not.toContain('<!here>');
    expect(approvedText).not.toContain('<!everyone>');
    expect(approvedText).not.toContain('<!subteam');
    expect(approvedText).toContain('Hello');
    expect(posted.channel).toBe('C2');
    expect(posted.thread_ts).toBe('1701.0002');
  });

  test('send_message does not post when approval is denied or fails, or access is denied', async () => {
    const slack1 = new FakeSlack();
    const denied = setupTools({
      slack: slack1,
      approve: async () => false,
    });
    const deniedResult = await runTool(denied.tools, 'send_message', { text: 'hello' }, makeCtx());
    expect(deniedResult.isError).toBe(true);
    expect(slack1.callsOf('chat.postMessage')).toHaveLength(0);

    const slack2 = new FakeSlack();
    const failed = setupTools({
      slack: slack2,
      approve: async () => {
        throw new Error('approval UI unavailable');
      },
    });
    const failedResult = await runTool(failed.tools, 'send_message', { text: 'hello' }, makeCtx());
    expect(failedResult.isError).toBe(true);
    expect(slack2.callsOf('chat.postMessage')).toHaveLength(0);

    const slack3 = new FakeSlack();
    slack3.conversationsInfo = async (args) => ({
      ok: true,
      channel: channelRecord(args.channel, args.channel === 'C2' ? { is_private: true } : {}),
    });
    const deniedAccess = setupTools({ slack: slack3 });
    const accessResult = await runTool(
      deniedAccess.tools,
      'send_message',
      { channel_id: 'C2', text: 'hello' },
      makeCtx(),
    );
    expect(accessResult.isError).toBe(true);
    expect(deniedAccess.approvals).toHaveLength(0);
    expect(slack3.callsOf('chat.postMessage')).toHaveLength(0);
  });

  test('send_message splits long text into section-sized chunks without changing it', async () => {
    const slack = new FakeSlack();
    const { tools, approvals } = setupTools({ slack });
    const text = `${'a'.repeat(2000)}\n${'b'.repeat(2000)}`;
    const result = await runTool(tools, 'send_message', { text }, makeCtx());
    expect(result.isError).toBeUndefined();
    expect(approvals).toHaveLength(1);
    const approved = approvalText(approvals[0]!);
    const posted = slack.callsOf<{ text: string }>('chat.postMessage');
    expect(posted.length).toBeGreaterThan(1);
    for (const message of posted) {
      expect(message.text.length).toBeLessThanOrEqual(3000);
    }
    expect(posted.map((message) => message.text).join('')).toBe(approved);

    expect(splitSlackText('short')).toEqual(['short']);
    expect(neutraliseMentions('a <!channel> b')).not.toContain('<!channel>');
  });

  test('send_message retries a rate-limited post', async () => {
    const slack = new FakeSlack();
    let attempts = 0;
    slack.chatPostMessage = async (args) => {
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error('slow down'), { status: 429, retryAfter: 0 });
      }
      return { ok: true, ts: '1700.0003', channel: args.channel };
    };
    const { tools, sleeps } = setupTools({ slack });
    const result = await runTool(tools, 'send_message', { text: 'hello' }, makeCtx());
    expect(result.isError).toBeUndefined();
    expect(attempts).toBe(2);
    expect(sleeps).toEqual([0]);
  });

  test('add_reaction validates emoji and applies conversation access', async () => {
    const slack = new FakeSlack();
    const { tools } = setupTools({ slack });
    const ctx = makeCtx();
    const bad = await runTool(tools, 'add_reaction', { name: 'not valid!' }, ctx);
    expect(bad.isError).toBe(true);
    expect(slack.callsOf('reactions.add')).toHaveLength(0);

    slack.usersInfo = async (args) => ({
      ok: true,
      user: verifiedUser({ id: args.user, is_ultra_restricted: true }),
    });
    const denied = await runTool(
      tools,
      'add_reaction',
      { channel_id: 'C2', name: ':thumbsup:' },
      ctx,
    );
    expect(denied.isError).toBe(true);
    expect(slack.callsOf('reactions.add')).toHaveLength(0);

    const allowed = await runTool(tools, 'add_reaction', { name: ':thumbsup:' }, ctx);
    expect(allowed.isError).toBeUndefined();
    expect(slack.callsOf('reactions.add')).toEqual([
      { channel: 'C1', timestamp: '1700.0001', name: 'thumbsup' },
    ]);
  });

  test('send_file rejects traversal, absolute paths, and symlinks', async () => {
    expect(() => resolveWorkspacePath('/ws', '../secret')).toThrow(/traversal/i);
    expect(() => resolveWorkspacePath('/ws', 'a/../../secret')).toThrow(/traversal/i);
    expect(() => resolveWorkspacePath('/ws', '/etc/passwd')).toThrow(/relative/i);
    expect(() => resolveWorkspacePath('/ws', 'a\\..\\secret')).toThrow(/invalid/i);
    expect(() => resolveWorkspacePath('/ws', 'a\0b')).toThrow(/invalid/i);

    const lstatPaths: string[] = [];
    const readPaths: string[] = [];
    const slack = new FakeSlack();
    const fs: WorkspaceFs = {
      lstat: async (path) => {
        lstatPaths.push(path);
        return { isFile: true, isSymbolicLink: false, size: 4 };
      },
      realpath: async (path) => path,
      readFile: async (path) => {
        readPaths.push(path);
        return new Uint8Array([1, 2, 3, 4]);
      },
    };
    const { tools } = setupTools({ slack, fs });
    const ctx = makeCtx();

    const traversed = await runTool(tools, 'send_file', { path: '../secret' }, ctx);
    expect(traversed.isError).toBe(true);
    expect(lstatPaths).toHaveLength(0);
    expect(readPaths).toHaveLength(0);
    expect(slack.callsOf('files.uploadV2')).toHaveLength(0);

    const absolute = await runTool(tools, 'send_file', { path: '/etc/passwd' }, ctx);
    expect(absolute.isError).toBe(true);
    expect(lstatPaths).toHaveLength(0);

    const symlinkFs: WorkspaceFs = {
      lstat: async () => ({ isFile: false, isSymbolicLink: true, size: 4 }),
      realpath: async (path) => path,
      readFile: async () => {
        throw new Error('must not read a symlink');
      },
    };
    const symlinkSetup = setupTools({ slack, fs: symlinkFs });
    const symlinkResult = await runTool(
      symlinkSetup.tools,
      'send_file',
      { path: 'link.txt' },
      ctx,
    );
    expect(symlinkResult.isError).toBe(true);
    expect(symlinkResult.text).toMatch(/symbolic/i);
    expect(slack.callsOf('files.uploadV2')).toHaveLength(0);

    const escapingFs: WorkspaceFs = {
      lstat: async () => ({ isFile: true, isSymbolicLink: false, size: 4 }),
      realpath: async (path) => (path.startsWith('/ws') ? '/etc/passwd' : '/ws'),
      readFile: async () => {
        throw new Error('must not read escaped path');
      },
    };
    const escapeSetup = setupTools({ slack, fs: escapingFs });
    const escapeResult = await runTool(escapeSetup.tools, 'send_file', { path: 'link/a.txt' }, ctx);
    expect(escapeResult.isError).toBe(true);
    expect(escapeResult.text).toMatch(/symbolic/i);
    expect(slack.callsOf('files.uploadV2')).toHaveLength(0);
  });

  test('send_file requires approval naming file, size and destination for other targets and refuses them in scheduled runs', async () => {
    const slack = new FakeSlack();
    const { tools, approvals } = setupTools({ slack });
    const dmCtx = makeCtx({ channelId: 'D1', isDm: true });

    const crossConversation = await runTool(
      tools,
      'send_file',
      { path: 'secret.txt', channel_id: 'C2' },
      dmCtx,
    );
    expect(crossConversation.isError).toBeUndefined();
    expect(approvals).toHaveLength(1);
    const request = approvals[0]!;
    expect(request.tool).toBe('send_file');
    expect(request.title).toContain('secret.txt');
    expect(request.title).toContain('4 bytes');
    expect(request.title).toContain('#chan-c2 (C2)');
    expect(request.args).toEqual({
      channel_id: 'C2',
      thread_ts: null,
      filename: 'secret.txt',
      size: 4,
    });

    const otherThread = await runTool(
      tools,
      'send_file',
      { path: 'note.txt', thread_ts: '1700.9999' },
      makeCtx(),
    );
    expect(otherThread.isError).toBeUndefined();
    expect(approvals).toHaveLength(2);
    expect(approvals[1]!.title).toContain('in thread 1700.9999');

    const sameTarget = await runTool(tools, 'send_file', { path: 'note.txt' }, makeCtx());
    expect(sameTarget.isError).toBeUndefined();
    expect(approvals).toHaveLength(2);

    const deniedSlack = new FakeSlack();
    const denied = setupTools({ slack: deniedSlack, approve: async () => false });
    const deniedResult = await runTool(
      denied.tools,
      'send_file',
      { path: 'secret.txt', channel_id: 'C2' },
      dmCtx,
    );
    expect(deniedResult.isError).toBe(true);
    expect(deniedResult.text).toMatch(/not approved/i);
    expect(deniedSlack.callsOf('files.uploadV2')).toHaveLength(0);

    const scheduled = setupTools({ slack: new FakeSlack() });
    const refused = await runTool(
      scheduled.tools,
      'send_file',
      { path: 'secret.txt', channel_id: 'C2' },
      makeCtx({ channelId: 'D1', isDm: true, scheduled: true }),
    );
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/scheduled runs/i);
    expect(scheduled.approvals).toHaveLength(0);
    expect(scheduled.slack.callsOf('files.uploadV2')).toHaveLength(0);

    const allowed = await runTool(
      scheduled.tools,
      'send_file',
      { path: 'secret.txt' },
      makeCtx({ scheduled: true }),
    );
    expect(allowed.isError).toBeUndefined();
    expect(scheduled.approvals).toHaveLength(0);
    expect(scheduled.slack.callsOf('files.uploadV2')).toHaveLength(1);
  });

  test('send_file reads inside the workspace and uploads through Slack', async () => {
    const slack = new FakeSlack();
    const bytes = Buffer.from('hello');
    const lstatPaths: string[] = [];
    const fs: WorkspaceFs = {
      lstat: async (path) => {
        lstatPaths.push(path);
        return { isFile: true, isSymbolicLink: false, size: bytes.byteLength };
      },
      realpath: async (path) => path.replace('/tmp/ws', '/private/tmp/ws'),
      readFile: async (path, maxBytes) => {
        expect(path).toBe('/tmp/ws/sub/note.txt');
        expect(maxBytes).toBeGreaterThanOrEqual(bytes.byteLength);
        return bytes;
      },
    };
    const { tools } = setupTools({
      slack,
      fs,
      workspaceDir: () => '/tmp/ws',
    });
    const result = await runTool(
      tools,
      'send_file',
      { path: 'sub/note.txt', channel_id: 'C1', comment: 'see <!channel>' },
      makeCtx(),
    );
    expect(result.isError).toBeUndefined();
    expect(lstatPaths).toEqual(['/tmp/ws/sub/note.txt']);
    const uploaded = slack.callsOf<{
      channel_id: string;
      filename: string;
      file: Buffer;
      initial_comment: string;
    }>('files.uploadV2')[0]!;
    expect(uploaded.channel_id).toBe('C1');
    expect(uploaded.filename).toBe('note.txt');
    expect(uploaded.file).toEqual(bytes);
    expect(uploaded.initial_comment).not.toContain('<!channel>');
  });

  test('send_file rejects files whose size is too large', async () => {
    const slack = new FakeSlack();
    let readCalled = false;
    const fs: WorkspaceFs = {
      lstat: async () => ({ isFile: true, isSymbolicLink: false, size: 100 }),
      realpath: async (path) => path,
      readFile: async () => {
        readCalled = true;
        return new Uint8Array(100);
      },
    };
    const { tools } = setupTools({ slack, fs, maxSendFileBytes: 10 });
    const result = await runTool(tools, 'send_file', { path: 'big.bin' }, makeCtx());
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/larger/i);
    expect(readCalled).toBe(false);
    expect(slack.callsOf('files.uploadV2')).toHaveLength(0);
  });
});

type FetchCall = { url: string; init: RequestInit };

function bytesResponse(bytes: Uint8Array, headers: Record<string, string> = {}): Response {
  return new Response(bytes, { status: 200, headers });
}

function makeDownloader(options: {
  responses: Array<Response | Error>;
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxRedirects?: number;
}) {
  const fetchCalls: FetchCall[] = [];
  const writes: Array<{ path: string; data: Uint8Array }> = [];
  const sleeps: number[] = [];
  let randomCounter = 0;
  const queue = [...options.responses];
  const downloader = createAttachmentDownloader({
    botToken: 'xoxb-test-token',
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      const next = queue.shift();
      if (!next) throw new Error(`unexpected fetch ${url}`);
      if (next instanceof Error) throw next;
      return next;
    },
    writeFile: async (path, data) => {
      writes.push({ path, data });
    },
    now: () => 1_700_000_000_000,
    randomId: () => `r${++randomCounter}`,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...(options.maxFiles === undefined ? {} : { maxFiles: options.maxFiles }),
    ...(options.maxFileBytes === undefined ? {} : { maxFileBytes: options.maxFileBytes }),
    ...(options.maxTotalBytes === undefined ? {} : { maxTotalBytes: options.maxTotalBytes }),
    ...(options.maxRedirects === undefined ? {} : { maxRedirects: options.maxRedirects }),
  });
  return { downloader, fetchCalls, writes, sleeps };
}

function slackFile(overrides: Partial<SlackAttachmentFile> = {}): SlackAttachmentFile {
  return {
    id: 'F1',
    name: 'photo.png',
    mimetype: 'image/png',
    url_private_download: 'https://files.slack.com/files-pri/T1-F1/photo.png',
    ...overrides,
  };
}

describe('attachments', () => {
  test('detects PNG, JPEG, GIF, WebP and PDF magic bytes', () => {
    expect(detectFileType(PNG_BYTES)).toBe('png');
    expect(detectFileType(JPEG_BYTES)).toBe('jpeg');
    expect(detectFileType(GIF_BYTES)).toBe('gif');
    expect(detectFileType(WEBP_BYTES)).toBe('webp');
    expect(detectFileType(PDF_BYTES)).toBe('pdf');
    expect(detectFileType(new TextEncoder().encode('<html>not an image</html>'))).toBeNull();
  });

  test('validates Slack https hosts strictly', () => {
    expect(isAllowedSlackFileUrl('https://files.slack.com/files-pri/T1-F1/a.png')).toBe(true);
    expect(isAllowedSlackFileUrl('https://slack-files.com/T1-F1-abc')).toBe(true);
    expect(isAllowedSlackFileUrl('http://files.slack.com/a.png')).toBe(false);
    expect(isAllowedSlackFileUrl('https://files.slack.com.evil.example/a.png')).toBe(false);
    expect(isAllowedSlackFileUrl('https://evil.example/files.slack.com/a.png')).toBe(false);
    expect(isAllowedSlackFileUrl('https://user:pass@files.slack.com/a.png')).toBe(false);
    expect(isAllowedSlackFileUrl('https://files.slack.com:8443/a.png')).toBe(false);
  });

  test('downloads with bot token, uses safe unique names and marks only images inline', async () => {
    const { downloader, fetchCalls, writes } = makeDownloader({
      responses: [
        bytesResponse(PNG_BYTES),
        bytesResponse(PNG_BYTES),
        bytesResponse(PDF_BYTES),
      ],
    });
    const files: SlackAttachmentFile[] = [
      slackFile({ id: 'F1', name: '../../weird name.png' }),
      slackFile({ id: 'F2', name: '../../weird name.png' }),
      slackFile({
        id: 'F3',
        name: 'report.pdf',
        mimetype: 'application/pdf',
        url_private_download: 'https://files.slack.com/files-pri/T1-F3/report.pdf',
      }),
    ];
    const result = await downloader.download(files, '/tmp/ws/attachments');

    expect(result.skipped).toHaveLength(0);
    expect(result.saved).toHaveLength(3);
    expect(result.inlineImages).toHaveLength(2);
    expect(result.saved[0]!.inline).toBe(true);
    expect(result.saved[1]!.inline).toBe(true);
    expect(result.saved[2]!).toMatchObject({
      detectedType: 'pdf',
      isImage: false,
      inline: false,
    });

    const first = basename(result.saved[0]!.path);
    const second = basename(result.saved[1]!.path);
    expect(first).not.toBe(second);
    expect(first).toMatch(/^attachment-1700000000000-0-r1-weird_name\.png$/);
    expect(second).toMatch(/^attachment-1700000000000-1-r2-weird_name\.png$/);
    expect(result.saved[0]!.path).toBe(join('/tmp/ws/attachments', first));
    expect(first).not.toContain('/');
    expect(first).not.toContain('..');

    expect(writes).toHaveLength(3);
    expect(writes[0]!.data).toEqual(PNG_BYTES);
    expect(writes[2]!.data).toEqual(PDF_BYTES);

    expect(fetchCalls).toHaveLength(3);
    for (const call of fetchCalls) {
      const headers = call.init.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer xoxb-test-token');
      expect(call.init.redirect).toBe('manual');
      expect(new URL(call.url).hostname).toBe('files.slack.com');
    }
  });

  test('rejects redirects to another host and never fetches them', async () => {
    const { downloader, fetchCalls, writes } = makeDownloader({
      responses: [
        new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example/steal.png' },
        }),
      ],
    });
    const result = await downloader.download([slackFile()], '/tmp/ws/attachments');
    expect(result.saved).toHaveLength(0);
    expect(result.inlineImages).toHaveLength(0);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]!.reason).toMatch(/not a Slack https host/i);
    expect(fetchCalls).toHaveLength(1);
    expect(writes).toHaveLength(0);
  });

  test('follows redirects on Slack hosts and rejects non-Slack initial URLs', async () => {
    const { downloader, fetchCalls } = makeDownloader({
      responses: [
        new Response(null, {
          status: 307,
          headers: { location: '/files-pri/T1-F1/real.png' },
        }),
        bytesResponse(PNG_BYTES),
      ],
    });
    const result = await downloader.download([slackFile()], '/tmp/ws/attachments');
    expect(result.saved).toHaveLength(1);
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[1]!.url).toBe('https://files.slack.com/files-pri/T1-F1/real.png');

    for (const url of [
      'http://files.slack.com/files-pri/T1-F1/photo.png',
      'https://files.slack.com.evil.example/photo.png',
      'https://evil.example/photo.png',
    ]) {
      const bad = makeDownloader({ responses: [] });
      const badResult = await bad.downloader.download(
        [slackFile({ url_private_download: url })],
        '/tmp/ws/attachments',
      );
      expect(badResult.saved).toHaveLength(0);
      expect(badResult.skipped[0]!.reason).toMatch(/not a Slack https host/i);
      expect(bad.fetchCalls).toHaveLength(0);
    }
  });

  test('aborts oversized streams that have no Content-Length', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(6));
        controller.enqueue(new Uint8Array(6));
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = new Response(stream, { status: 200 });
    expect(response.headers.get('content-length')).toBeNull();

    const { downloader, writes } = makeDownloader({
      responses: [response],
      maxFileBytes: 8,
    });
    const result = await downloader.download([slackFile()], '/tmp/ws/attachments');
    expect(result.saved).toHaveLength(0);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]!.reason).toMatch(/larger than the 8-byte limit/i);
    expect(writes).toHaveLength(0);
    expect(cancelled).toBe(true);
  });

  test('skips files whose Content-Length exceeds the limit', async () => {
    const { downloader, writes } = makeDownloader({
      responses: [bytesResponse(PNG_BYTES, { 'content-length': '99999' })],
      maxFileBytes: 8,
    });
    const result = await downloader.download([slackFile()], '/tmp/ws/attachments');
    expect(result.saved).toHaveLength(0);
    expect(result.skipped[0]!.reason).toMatch(/larger than the 8-byte limit/i);
    expect(writes).toHaveLength(0);
  });

  test('saves mislabelled images non-inline with a reason and trusts magic bytes over names', async () => {
    const { downloader, writes } = makeDownloader({
      responses: [
        bytesResponse(PDF_BYTES),
        bytesResponse(new TextEncoder().encode('<html>nope</html>')),
        bytesResponse(JPEG_BYTES),
        bytesResponse(PNG_BYTES),
      ],
    });
    const result = await downloader.download(
      [
        slackFile({ id: 'F1', name: 'fake.png', mimetype: 'image/png' }),
        slackFile({ id: 'F2', name: 'fake2.png', mimetype: 'image/png' }),
        slackFile({ id: 'F3', name: 'actually-jpeg.png', mimetype: 'image/png' }),
        slackFile({ id: 'F4', name: 'no-extension', mimetype: 'image/png' }),
      ],
      '/tmp/ws/attachments',
    );

    expect(result.skipped).toHaveLength(0);
    expect(result.inlineImages).toHaveLength(2);
    expect(result.saved).toHaveLength(4);
    expect(result.saved[0]).toMatchObject({
      fileId: 'F1',
      detectedType: 'pdf',
      isImage: false,
      inline: false,
    });
    expect(result.saved[0]!.reason).toMatch(/mislabelled image/i);
    expect(result.saved[1]).toMatchObject({
      fileId: 'F2',
      detectedType: null,
      isImage: false,
      inline: false,
    });
    expect(result.saved[1]!.reason).toMatch(/labelled as an image/i);
    expect(result.saved[1]!.path.endsWith('.png')).toBe(true);
    expect(result.saved[2]).toMatchObject({
      fileId: 'F3',
      detectedType: 'jpeg',
      inline: true,
    });
    expect(result.saved[2]!.path.endsWith('.jpg')).toBe(true);
    expect(result.saved[3]).toMatchObject({
      fileId: 'F4',
      detectedType: 'png',
      inline: true,
    });
    expect(result.saved[3]!.path.endsWith('.png')).toBe(true);
    expect(writes).toHaveLength(4);
  });

  test('saves ordinary files non-inline under size limits and enforces count and total limits', async () => {
    const text = new TextEncoder().encode('just text');
    const csv = new TextEncoder().encode('a,b\n1,2\n');
    const docx = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
    const ordinary = makeDownloader({
      responses: [bytesResponse(text), bytesResponse(csv), bytesResponse(docx)],
    });
    const ordinaryResult = await ordinary.downloader.download(
      [
        slackFile({ id: 'T1', mimetype: 'text/plain', name: 'notes.txt' }),
        slackFile({ id: 'T2', mimetype: 'text/csv', name: 'data.csv' }),
        slackFile({
          id: 'T3',
          mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          name: 'report.docx',
        }),
      ],
      '/tmp/ws/attachments',
    );
    expect(ordinaryResult.skipped).toHaveLength(0);
    expect(ordinaryResult.inlineImages).toHaveLength(0);
    expect(ordinaryResult.saved).toHaveLength(3);
    expect(ordinaryResult.saved.map((item) => item.inline)).toEqual([false, false, false]);
    expect(ordinaryResult.saved.map((item) => item.isImage)).toEqual([false, false, false]);
    expect(ordinaryResult.saved.map((item) => item.detectedType)).toEqual([null, null, null]);
    expect(ordinaryResult.saved[0]!.path.endsWith('.txt')).toBe(true);
    expect(ordinaryResult.saved[1]!.path.endsWith('.csv')).toBe(true);
    expect(ordinaryResult.saved[2]!.path.endsWith('.docx')).toBe(true);
    for (const saved of ordinaryResult.saved) {
      expect(saved.reason).toMatch(/not sent inline/i);
    }
    expect(ordinary.writes.map((write) => write.data)).toEqual([text, csv, docx]);

    const oversizedOrdinary = makeDownloader({
      responses: [bytesResponse(new TextEncoder().encode('x'.repeat(20)))],
      maxFileBytes: 10,
    });
    const oversizedResult = await oversizedOrdinary.downloader.download(
      [slackFile({ id: 'T1', mimetype: 'text/plain', name: 'big.txt' })],
      '/tmp/ws/attachments',
    );
    expect(oversizedResult.saved).toHaveLength(0);
    expect(oversizedResult.skipped[0]!.reason).toMatch(/larger than the 10-byte limit/i);
    expect(oversizedOrdinary.writes).toHaveLength(0);

    const countLimited = makeDownloader({
      responses: [bytesResponse(PNG_BYTES)],
      maxFiles: 1,
    });
    const countResult = await countLimited.downloader.download(
      [slackFile({ id: 'F1' }), slackFile({ id: 'F2' })],
      '/tmp/ws/attachments',
    );
    expect(countResult.saved).toHaveLength(1);
    expect(countResult.skipped).toHaveLength(1);
    expect(countResult.skipped[0]!.reason).toMatch(/attachment limit of 1 exceeded/i);
    expect(countLimited.fetchCalls).toHaveLength(1);

    const totalLimited = makeDownloader({
      responses: [bytesResponse(PNG_BYTES), bytesResponse(PNG_BYTES)],
      maxFileBytes: 100,
      maxTotalBytes: 10,
    });
    const totalResult = await totalLimited.downloader.download(
      [slackFile({ id: 'F1' }), slackFile({ id: 'F2' })],
      '/tmp/ws/attachments',
    );
    expect(totalResult.saved).toHaveLength(1);
    expect(totalResult.skipped).toHaveLength(1);
    expect(totalResult.skipped[0]!.reason).toMatch(/total attachment size/i);
  });

  test('skips downloads that fail and files without a supported Slack URL', async () => {
    const httpFailure = makeDownloader({
      responses: [new Response('nope', { status: 500 })],
    });
    const failed = await httpFailure.downloader.download(
      [slackFile({ id: 'F1', mimetype: 'text/plain', name: 'notes.txt' })],
      '/tmp/ws/attachments',
    );
    expect(failed.saved).toHaveLength(0);
    expect(failed.skipped[0]!.reason).toBe('Slack returned HTTP 500');
    expect(httpFailure.writes).toHaveLength(0);

    const missingUrl = makeDownloader({ responses: [] });
    const missing = await missingUrl.downloader.download(
      [
        slackFile({
          id: 'F2',
          mimetype: 'text/plain',
          name: 'notes.txt',
          url_private_download: undefined,
          url_private: undefined,
        }),
      ],
      '/tmp/ws/attachments',
    );
    expect(missing.saved).toHaveLength(0);
    expect(missing.skipped[0]!.reason).toMatch(/no download URL/i);
    expect(missingUrl.fetchCalls).toHaveLength(0);
  });
});
