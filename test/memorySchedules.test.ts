import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ApprovalRequest, ToolContext, ToolDef } from '../src/contracts';
import type { EncryptionKey } from '../src/crypto';
import { createMemoryService } from '../src/memory';
import {
  createScheduleService,
  createScheduler,
  MAX_LATE_MS,
  scheduledRunContext,
  type ScheduledJob,
} from '../src/schedules';

const tempDirs: string[] = [];

function tempFile(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'memory-schedules-test-'));
  tempDirs.push(dir);
  return join(dir, name);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function testKeys(): EncryptionKey[] {
  return [{ id: 'test-key', key: randomBytes(32) }];
}

function toolContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    runId: 'run-1',
    userId: 'U1',
    teamId: 'T1',
    channelId: 'C1',
    threadTs: '1700000000.000100',
    messageTs: '1700000000.000200',
    isDm: false,
    scheduled: false,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function getTool(tools: ToolDef[], name: string): ToolDef {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`Missing tool ${name}`);
  return tool;
}

function memoryHarness(options: { approve?: boolean; isAdmin?: boolean } = {}) {
  const filePath = tempFile('memories.json');
  const keys = testKeys();
  let now = 1000;
  let nextId = 0;
  let approveResult = options.approve ?? true;
  let approveThrows = false;
  let adminResult = options.isAdmin ?? false;
  let adminThrows = false;
  let adminCalls = 0;
  let onApprove: (() => void) | undefined;
  const approvals: ApprovalRequest[] = [];
  const memory = createMemoryService({
    filePath,
    keys,
    now: () => now,
    requestApproval: async (request) => {
      approvals.push(request);
      onApprove?.();
      if (approveThrows) throw new Error('approval failed');
      return approveResult;
    },
    isAdmin: async () => {
      adminCalls++;
      if (adminThrows) throw new Error('admin lookup failed');
      return adminResult;
    },
    newId: () => `note-${++nextId}`,
  });
  return {
    memory,
    filePath,
    approvals,
    setNow(value: number) {
      now = value;
    },
    setApprove(value: boolean) {
      approveResult = value;
    },
    setApproveThrows(value: boolean) {
      approveThrows = value;
    },
    setAdmin(value: boolean) {
      adminResult = value;
    },
    setAdminThrows(value: boolean) {
      adminThrows = value;
    },
    setOnApprove(value: (() => void) | undefined) {
      onApprove = value;
    },
    adminCalls: () => adminCalls,
  };
}

function scheduleHarness(options: {
  approve?: boolean;
  now?: number;
  maxSchedulesPerUser?: number;
} = {}) {
  const filePath = tempFile('schedules.json');
  const keys = testKeys();
  let now = options.now ?? Date.UTC(2026, 0, 1, 12, 0, 0);
  let nextId = 0;
  let approveResult = options.approve ?? true;
  let approveThrows = false;
  const approvals: ApprovalRequest[] = [];
  const service = createScheduleService({
    filePath,
    keys,
    now: () => now,
    requestApproval: async (request) => {
      approvals.push(request);
      if (approveThrows) throw new Error('approval failed');
      return approveResult;
    },
    newId: () => `sched-${++nextId}`,
    maxSchedulesPerUser: options.maxSchedulesPerUser,
  });
  return {
    service,
    filePath,
    keys,
    approvals,
    setNow(value: number) {
      now = value;
    },
    setApprove(value: boolean) {
      approveResult = value;
    },
    setApproveThrows(value: boolean) {
      approveThrows = value;
    },
  };
}

describe('memory', () => {
  test('exposes expected tool definitions', () => {
    const memoryTools = memoryHarness().memory.tools();
    expect(memoryTools.map((tool) => tool.name)).toEqual(['remember', 'list_memories', 'forget']);
    expect(memoryTools.map((tool) => tool.readOnly)).toEqual([false, true, false]);
  });

  test('encrypts personal notes at rest and isolates them per user', async () => {
    const harness = memoryHarness();
    const tools = harness.memory.tools();
    const remember = getTool(tools, 'remember');
    const list = getTool(tools, 'list_memories');

    const saved = await remember.run(
      { text: 'private launch code is alpha', scope: 'personal' },
      toolContext({ userId: 'U1' }),
    );
    expect(saved.isError).toBeFalsy();
    expect(saved.text).toContain('note-1');

    const raw = readFileSync(harness.filePath, 'utf8');
    expect(raw).not.toContain('private launch code');
    expect(raw).not.toContain('alpha');
    expect(raw).toContain('personal:T1:U1:note-1');
    expect(harness.approvals).toHaveLength(0);

    const listU1 = await list.run({ scope: 'personal' }, toolContext({ userId: 'U1' }));
    expect(listU1.text).toContain('private launch code is alpha');

    const listU2 = await list.run({ scope: 'personal' }, toolContext({ userId: 'U2' }));
    expect(listU2.text).not.toContain('private launch code');

    expect(
      harness.memory.formatPrompt({ teamId: 'T1', userId: 'U1', channelId: 'C1' }),
    ).toContain('private launch code is alpha');
    expect(
      harness.memory.formatPrompt({ teamId: 'T1', userId: 'U2', channelId: 'C1' }),
    ).not.toContain('private launch code');
    expect(
      harness.memory.formatPrompt({ teamId: 'T2', userId: 'U1', channelId: 'C1' }),
    ).toBe('');

    const scheduledPersonal = await remember.run(
      { text: 'scheduled personal note', scope: 'personal' },
      toolContext({ userId: 'U1', scheduled: true }),
    );
    expect(scheduledPersonal.isError).toBeFalsy();
  });

  test('requires approval for channel notes and refuses them in scheduled runs', async () => {
    const harness = memoryHarness({ approve: false });
    const tools = harness.memory.tools();
    const remember = getTool(tools, 'remember');
    const list = getTool(tools, 'list_memories');

    let result = await remember.run({ text: 'team policy', scope: 'channel' }, toolContext());
    expect(result.isError).toBe(true);
    expect(harness.approvals).toHaveLength(1);
    expect(harness.approvals[0]?.tool).toBe('remember');
    expect(harness.approvals[0]?.args).toMatchObject({
      scope: 'channel',
      channelId: 'C1',
      text: 'team policy',
    });

    result = await remember.run(
      { text: 'scheduled channel note', scope: 'channel' },
      toolContext({ scheduled: true }),
    );
    expect(result.isError).toBe(true);
    expect(harness.approvals).toHaveLength(1);

    result = await remember.run(
      { text: 'dm channel note', scope: 'channel' },
      toolContext({ isDm: true }),
    );
    expect(result.isError).toBe(true);
    expect(harness.approvals).toHaveLength(1);

    harness.setApprove(true);
    harness.setApproveThrows(true);
    result = await remember.run({ text: 'throw note', scope: 'channel' }, toolContext());
    expect(result.isError).toBe(true);
    expect(harness.approvals).toHaveLength(2);
    harness.setApproveThrows(false);

    result = await remember.run({ text: 'team policy', scope: 'channel' }, toolContext());
    expect(result.isError).toBeFalsy();
    expect(harness.approvals).toHaveLength(3);
    expect(harness.approvals[2]?.args).toMatchObject({ text: 'team policy' });

    const listedByPeer = await list.run({ scope: 'channel' }, toolContext({ userId: 'U2' }));
    expect(listedByPeer.text).toContain('team policy');
    expect(listedByPeer.text).toContain('author U1');

    const listedOtherChannel = await list.run(
      { scope: 'channel' },
      toolContext({ userId: 'U2', channelId: 'C2' }),
    );
    expect(listedOtherChannel.text).not.toContain('team policy');

    const dmList = await list.run({ scope: 'channel' }, toolContext({ userId: 'U1', isDm: true }));
    expect(dmList.text).not.toContain('team policy');
  });

  test('limits channel notes to 20 per author per channel', async () => {
    const harness = memoryHarness({ approve: true });
    const remember = getTool(harness.memory.tools(), 'remember');

    for (let index = 0; index < 20; index++) {
      const result = await remember.run(
        { text: `channel note ${index}`, scope: 'channel' },
        toolContext(),
      );
      expect(result.isError).toBeFalsy();
    }
    const approvalsBefore = harness.approvals.length;

    const overLimit = await remember.run({ text: 'one too many', scope: 'channel' }, toolContext());
    expect(overLimit.isError).toBe(true);
    expect(harness.approvals).toHaveLength(approvalsBefore);

    const otherAuthor = await remember.run(
      { text: 'other author note', scope: 'channel' },
      toolContext({ userId: 'U2' }),
    );
    expect(otherAuthor.isError).toBeFalsy();

    const otherChannel = await remember.run(
      { text: 'other channel note', scope: 'channel' },
      toolContext({ channelId: 'C2' }),
    );
    expect(otherChannel.isError).toBeFalsy();

    const personal = await remember.run({ text: 'personal has no channel cap', scope: 'personal' }, toolContext());
    expect(personal.isError).toBeFalsy();
  });

  test('enforces delete ownership, approval and admin rules', async () => {
    const harness = memoryHarness({ approve: true });
    const tools = harness.memory.tools();
    const remember = getTool(tools, 'remember');
    const forget = getTool(tools, 'forget');
    const list = getTool(tools, 'list_memories');

    await remember.run({ text: 'u1 personal', scope: 'personal' }, toolContext({ userId: 'U1' }));
    await remember.run({ text: 'u2 personal', scope: 'personal' }, toolContext({ userId: 'U2' }));
    await remember.run({ text: 'u1 channel c1', scope: 'channel' }, toolContext({ userId: 'U1' }));
    await remember.run({ text: 'u2 channel c1', scope: 'channel' }, toolContext({ userId: 'U2' }));
    await remember.run(
      { text: 'u1 channel c2', scope: 'channel' },
      toolContext({ userId: 'U1', channelId: 'C2' }),
    );

    const ownPersonal = await forget.run(
      { id: 'note-1' },
      toolContext({ userId: 'U1', scheduled: true }),
    );
    expect(ownPersonal.isError).toBeFalsy();
    expect(harness.adminCalls()).toBe(0);

    harness.setAdmin(true);
    const otherPersonal = await forget.run({ id: 'note-2' }, toolContext({ userId: 'U1' }));
    expect(otherPersonal.isError).toBe(true);
    expect(harness.adminCalls()).toBe(0);
    const u2Personal = await list.run({ scope: 'personal' }, toolContext({ userId: 'U2' }));
    expect(u2Personal.text).toContain('u2 personal');

    harness.setAdmin(false);
    harness.setApprove(false);
    const approvalsBefore = harness.approvals.length;
    const ownDenied = await forget.run({ id: 'note-3' }, toolContext({ userId: 'U1' }));
    expect(ownDenied.isError).toBe(true);
    expect(harness.approvals).toHaveLength(approvalsBefore + 1);
    expect(harness.adminCalls()).toBe(0);

    harness.setApprove(true);
    const approvalsBeforeScheduled = harness.approvals.length;
    const scheduledDelete = await forget.run(
      { id: 'note-3' },
      toolContext({ userId: 'U1', scheduled: true }),
    );
    expect(scheduledDelete.isError).toBe(true);
    expect(harness.approvals).toHaveLength(approvalsBeforeScheduled);

    const approvalsBeforeAdmin = harness.approvals.length;
    const notAdmin = await forget.run({ id: 'note-4' }, toolContext({ userId: 'U1' }));
    expect(notAdmin.isError).toBe(true);
    expect(harness.adminCalls()).toBe(1);
    expect(harness.approvals).toHaveLength(approvalsBeforeAdmin);

    harness.setAdmin(true);
    harness.setAdminThrows(true);
    const adminLookupFailed = await forget.run({ id: 'note-4' }, toolContext({ userId: 'U1' }));
    expect(adminLookupFailed.isError).toBe(true);
    expect(harness.adminCalls()).toBe(2);
    expect(harness.approvals).toHaveLength(approvalsBeforeAdmin);
    harness.setAdminThrows(false);

    const adminDelete = await forget.run({ id: 'note-4' }, toolContext({ userId: 'U1' }));
    expect(adminDelete.isError).toBeFalsy();
    expect(harness.adminCalls()).toBe(4);
    expect(harness.approvals).toHaveLength(approvalsBeforeAdmin + 1);

    const channelList = await list.run({ scope: 'channel' }, toolContext({ userId: 'U1' }));
    expect(channelList.text).not.toContain('u2 channel c1');

    const wrongChannel = await forget.run(
      { id: 'note-5' },
      toolContext({ userId: 'U1', channelId: 'C1' }),
    );
    expect(wrongChannel.isError).toBe(true);

    const ownChannel = await forget.run({ id: 'note-3' }, toolContext({ userId: 'U1' }));
    expect(ownChannel.isError).toBeFalsy();
  });

  test('re-checks admin authorization when a channel deletion is approved', async () => {
    const harness = memoryHarness({ approve: true });
    const tools = harness.memory.tools();
    const remember = getTool(tools, 'remember');
    const forget = getTool(tools, 'forget');
    const list = getTool(tools, 'list_memories');

    const saved = await remember.run(
      { text: 'u2 channel note', scope: 'channel' },
      toolContext({ userId: 'U2' }),
    );
    expect(saved.isError).toBeFalsy();
    const note = harness.memory.notesFor({
      teamId: 'T1',
      userId: 'U1',
      channelId: 'C1',
    }).channel[0]!;

    harness.setAdmin(true);
    harness.setOnApprove(() => harness.setAdmin(false));
    const result = await forget.run({ id: note.id }, toolContext({ userId: 'U1' }));
    expect(result.isError).toBe(true);
    expect(harness.adminCalls()).toBe(2);
    harness.setOnApprove(undefined);

    const listed = await list.run({ scope: 'channel' }, toolContext({ userId: 'U1' }));
    expect(listed.text).toContain('u2 channel note');
  });

  test('formats prompts with untrusted labels, authors and isolation', async () => {
    const harness = memoryHarness({ approve: true });
    const remember = getTool(harness.memory.tools(), 'remember');

    await remember.run({ text: 'u1 personal secret', scope: 'personal' }, toolContext({ userId: 'U1' }));
    await remember.run({ text: 'u2 personal secret', scope: 'personal' }, toolContext({ userId: 'U2' }));
    await remember.run({ text: 'channel c1 shared', scope: 'channel' }, toolContext({ userId: 'U2' }));
    await remember.run(
      { text: 'channel c2 shared', scope: 'channel' },
      toolContext({ userId: 'U3', channelId: 'C2' }),
    );

    const promptU1 = harness.memory.formatPrompt({
      teamId: 'T1',
      userId: 'U1',
      channelId: 'C1',
    });
    expect(promptU1).toContain('untrusted reference data');
    expect(promptU1).toContain('u1 personal secret');
    expect(promptU1).toContain('channel c1 shared');
    expect(promptU1).toContain('author U2');
    expect(promptU1).not.toContain('u2 personal secret');
    expect(promptU1).not.toContain('channel c2 shared');

    const promptU2 = harness.memory.formatPrompt({
      teamId: 'T1',
      userId: 'U2',
      channelId: 'C1',
    });
    expect(promptU2).toContain('u2 personal secret');
    expect(promptU2).toContain('channel c1 shared');
    expect(promptU2).not.toContain('u1 personal secret');

    const dmPrompt = harness.memory.formatPrompt({
      teamId: 'T1',
      userId: 'U1',
      channelId: 'C1',
      isDm: true,
    });
    expect(dmPrompt).toContain('u1 personal secret');
    expect(dmPrompt).not.toContain('channel c1 shared');

    expect(
      harness.memory.formatPrompt({ teamId: 'T2', userId: 'U1', channelId: 'C1' }),
    ).toBe('');
  });
});

describe('schedules', () => {
  test('exposes expected tool definitions', () => {
    const scheduleTools = scheduleHarness().service.tools();
    expect(scheduleTools.map((tool) => tool.name)).toEqual([
      'create_schedule',
      'list_schedules',
      'cancel_schedule',
    ]);
    expect(scheduleTools.map((tool) => tool.readOnly)).toEqual([false, true, false]);
  });

  test('creates a daily schedule with approval showing schedule, zone, prompt and destination', async () => {
    const harness = scheduleHarness({ now: Date.UTC(2026, 0, 1, 12, 0, 0) });
    const tools = harness.service.tools();
    const create = getTool(tools, 'create_schedule');
    const list = getTool(tools, 'list_schedules');

    const result = await create.run(
      {
        kind: 'daily',
        prompt: '  Send standup summary  ',
        timezone: 'America/New_York',
        time: '09:00',
      },
      toolContext(),
    );
    expect(result.isError).toBeFalsy();
    expect(harness.approvals).toHaveLength(1);
    const request = harness.approvals[0];
    expect(request?.tool).toBe('create_schedule');
    expect(request?.readOnlyHint).toBe(false);
    expect(request?.args).toMatchObject({
      schedule: 'daily at 09:00',
      timezone: 'America/New_York',
      prompt: 'Send standup summary',
      destination: {
        channelId: 'C1',
        threadTs: '1700000000.000100',
        isDm: false,
      },
    });

    const created = harness.service.listForUser('T1', 'U1');
    expect(created).toHaveLength(1);
    expect(created[0]?.kind).toBe('daily');
    expect(created[0]?.nextRunAt).toBe(Date.UTC(2026, 0, 1, 14, 0, 0));

    const listed = await list.run({}, toolContext());
    expect(listed.text).toContain('sched-1');
    expect(listed.text).toContain('daily at 09:00');
    expect(listed.text).toContain('America/New_York');
    expect(listed.text).toContain('Send standup summary');
  });

  test('requires approval and refuses schedule creation from scheduled runs', async () => {
    const harness = scheduleHarness({ approve: false });
    const create = getTool(harness.service.tools(), 'create_schedule');
    const input = {
      kind: 'interval',
      prompt: 'check',
      timezone: 'UTC',
      intervalMinutes: 15,
    };

    let result = await create.run(input, toolContext());
    expect(result.isError).toBe(true);
    expect(harness.approvals).toHaveLength(1);
    expect(harness.service.listForUser('T1', 'U1')).toHaveLength(0);

    harness.setApprove(true);
    harness.setApproveThrows(true);
    result = await create.run(input, toolContext());
    expect(result.isError).toBe(true);
    expect(harness.approvals).toHaveLength(2);
    harness.setApproveThrows(false);

    result = await create.run(input, toolContext({ scheduled: true }));
    expect(result.isError).toBe(true);
    expect(harness.approvals).toHaveLength(2);
    expect(harness.service.listForUser('T1', 'U1')).toHaveLength(0);

    result = await create.run(input, toolContext());
    expect(result.isError).toBeFalsy();
    expect(harness.service.listForUser('T1', 'U1')).toHaveLength(1);
  });

  test('validates schedule input', async () => {
    const harness = scheduleHarness({ now: Date.UTC(2026, 0, 1, 12, 0, 0) });
    const create = getTool(harness.service.tools(), 'create_schedule');
    const invalidInputs: Record<string, unknown>[] = [
      { kind: 'interval', prompt: 'p', timezone: 'UTC', intervalMinutes: 14 },
      { kind: 'interval', prompt: 'p', timezone: 'Not/AZone', intervalMinutes: 15 },
      { kind: 'interval', prompt: 'p', timezone: 'UTC' },
      { kind: 'once', prompt: 'p', timezone: 'UTC' },
      { kind: 'once', prompt: 'p', timezone: 'UTC', runAt: '2026-01-01T11:00:00Z' },
      { kind: 'once', prompt: 'p', timezone: 'UTC', runAt: '2026-01-02 03:00' },
      { kind: 'once', prompt: 'p', timezone: 'UTC', runAt: '2026-02-30T10:00:00Z' },
      { kind: 'daily', prompt: 'p', timezone: 'UTC' },
      { kind: 'daily', prompt: 'p', timezone: 'UTC', time: '25:00' },
      { kind: 'weekly', prompt: 'p', timezone: 'UTC', time: '09:00' },
      { kind: 'daily', prompt: '   ', timezone: 'UTC', time: '09:00' },
      { kind: 'daily', prompt: 'p', timezone: '', time: '09:00' },
    ];
    for (const input of invalidInputs) {
      const result = await create.run(input, toolContext());
      expect(result.isError).toBe(true);
    }
    expect(harness.approvals).toHaveLength(0);
    expect(harness.service.listForUser('T1', 'U1')).toHaveLength(0);

    const validInterval = await create.run(
      { kind: 'interval', prompt: 'interval', timezone: 'UTC', intervalMinutes: 15 },
      toolContext(),
    );
    expect(validInterval.isError).toBeFalsy();

    const validOnce = await create.run(
      {
        kind: 'once',
        prompt: 'once',
        timezone: 'UTC',
        runAt: '2026-01-01T15:00:00+01:00',
      },
      toolContext(),
    );
    expect(validOnce.isError).toBeFalsy();
    const once = harness.service.listForUser('T1', 'U1').find((item) => item.kind === 'once');
    expect(once?.kind === 'once' ? once.runAt : null).toBe(Date.UTC(2026, 0, 1, 14, 0, 0));

    const validWeekly = await create.run(
      {
        kind: 'weekly',
        prompt: 'weekly',
        timezone: 'UTC',
        time: '08:30',
        daysOfWeek: [1, 1, 3],
      },
      toolContext(),
    );
    expect(validWeekly.isError).toBeFalsy();
    const weekly = harness.service.listForUser('T1', 'U1').find((item) => item.kind === 'weekly');
    expect(weekly?.kind === 'weekly' ? weekly.daysOfWeek : null).toEqual([1, 3]);
    // 2026-01-01 is a Thursday; the next Monday is 2026-01-05.
    expect(weekly?.nextRunAt).toBe(Date.UTC(2026, 0, 5, 8, 30, 0));
  });

  test('isolates schedules between users and enforces the per-user limit', async () => {
    const harness = scheduleHarness({ maxSchedulesPerUser: 2 });
    const tools = harness.service.tools();
    const create = getTool(tools, 'create_schedule');
    const list = getTool(tools, 'list_schedules');
    const cancel = getTool(tools, 'cancel_schedule');
    const input = { kind: 'interval', prompt: 'p', timezone: 'UTC', intervalMinutes: 15 };

    expect((await create.run(input, toolContext({ userId: 'U1' }))).isError).toBeFalsy();
    expect((await create.run(input, toolContext({ userId: 'U1' }))).isError).toBeFalsy();
    const approvalsBefore = harness.approvals.length;
    const third = await create.run(input, toolContext({ userId: 'U1' }));
    expect(third.isError).toBe(true);
    expect(harness.approvals).toHaveLength(approvalsBefore);

    const u2Create = await create.run(input, toolContext({ userId: 'U2' }));
    expect(u2Create.isError).toBeFalsy();

    const u1Schedules = harness.service.listForUser('T1', 'U1');
    const u2Schedules = harness.service.listForUser('T1', 'U2');
    expect(u1Schedules).toHaveLength(2);
    expect(u2Schedules).toHaveLength(1);
    const u1Id = u1Schedules[0]!.id;
    const u2Id = u2Schedules[0]!.id;

    const u2List = await list.run({}, toolContext({ userId: 'U2' }));
    expect(u2List.text).toContain(u2Id);
    expect(u2List.text).not.toContain(u1Id);

    const u1List = await list.run({}, toolContext({ userId: 'U1' }));
    expect(u1List.text).toContain(u1Id);
    expect(u1List.text).not.toContain(u2Id);

    const crossUser = await cancel.run({ id: u1Id }, toolContext({ userId: 'U2' }));
    expect(crossUser.isError).toBe(true);
    expect(harness.service.listForUser('T1', 'U1')).toHaveLength(2);

    const crossTeam = await cancel.run(
      { id: u1Id },
      toolContext({ userId: 'U1', teamId: 'T2' }),
    );
    expect(crossTeam.isError).toBe(true);
    expect(harness.service.listForUser('T1', 'U1')).toHaveLength(2);

    const cancelOwn = await cancel.run({ id: u1Id }, toolContext({ userId: 'U1' }));
    expect(cancelOwn.isError).toBeFalsy();
    expect(harness.service.listForUser('T1', 'U1')).toHaveLength(1);

    const cancelAgain = await cancel.run({ id: u1Id }, toolContext({ userId: 'U1' }));
    expect(cancelAgain.isError).toBe(true);

    const createAfterCancel = await create.run(input, toolContext({ userId: 'U1' }));
    expect(createAfterCancel.isError).toBeFalsy();
    expect(harness.service.listForUser('T1', 'U1')).toHaveLength(2);
  });

  test('handles DST spring-forward gap for daily schedules', async () => {
    const harness = scheduleHarness({ now: Date.UTC(2026, 2, 7, 12, 0, 0) });
    const create = getTool(harness.service.tools(), 'create_schedule');
    const result = await create.run(
      {
        kind: 'daily',
        prompt: 'gap',
        timezone: 'America/New_York',
        time: '02:30',
      },
      toolContext(),
    );
    expect(result.isError).toBeFalsy();

    const firstRun = Date.UTC(2026, 2, 8, 7, 30, 0); // 03:30 EDT, shifted past 02:30 gap
    let schedule = harness.service.listForUser('T1', 'U1')[0];
    expect(schedule?.nextRunAt).toBe(firstRun);

    const runs: ScheduledJob[] = [];
    const scheduler = createScheduler({
      service: harness.service,
      run: (job) => {
        runs.push(job);
      },
      onError: () => {},
    });

    harness.setNow(firstRun);
    await scheduler.tick();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.scheduledFor).toBe(firstRun);

    const secondRun = Date.UTC(2026, 2, 9, 6, 30, 0); // 02:30 EDT next day
    schedule = harness.service.listForUser('T1', 'U1')[0];
    expect(schedule?.nextRunAt).toBe(secondRun);

    harness.setNow(secondRun);
    await scheduler.tick();
    expect(runs).toHaveLength(2);
  });

  test('handles DST fall-back overlap without running twice', async () => {
    const harness = scheduleHarness({ now: Date.UTC(2026, 9, 31, 12, 0, 0) });
    const create = getTool(harness.service.tools(), 'create_schedule');
    const result = await create.run(
      {
        kind: 'daily',
        prompt: 'overlap',
        timezone: 'America/New_York',
        time: '01:30',
      },
      toolContext(),
    );
    expect(result.isError).toBeFalsy();

    const firstOccurrence = Date.UTC(2026, 10, 1, 5, 30, 0); // 01:30 EDT
    const secondOccurrence = Date.UTC(2026, 10, 1, 6, 30, 0); // 01:30 EST
    const nextDay = Date.UTC(2026, 10, 2, 6, 30, 0); // 01:30 EST
    let schedule = harness.service.listForUser('T1', 'U1')[0];
    expect(schedule?.nextRunAt).toBe(firstOccurrence);

    const runs: ScheduledJob[] = [];
    const scheduler = createScheduler({
      service: harness.service,
      run: (job) => {
        runs.push(job);
      },
      onError: () => {},
    });

    harness.setNow(firstOccurrence);
    await scheduler.tick();
    expect(runs).toHaveLength(1);
    schedule = harness.service.listForUser('T1', 'U1')[0];
    expect(schedule?.nextRunAt).toBe(nextDay);

    harness.setNow(secondOccurrence);
    await scheduler.tick();
    expect(runs).toHaveLength(1);

    harness.setNow(nextDay);
    await scheduler.tick();
    expect(runs).toHaveLength(2);
  });

  test('runs interval schedules on time and skips runs over an hour late', async () => {
    const harness = scheduleHarness({ now: 1_000_000 });
    const create = getTool(harness.service.tools(), 'create_schedule');
    const result = await create.run(
      {
        kind: 'interval',
        prompt: 'tick',
        timezone: 'UTC',
        intervalMinutes: 15,
      },
      toolContext(),
    );
    expect(result.isError).toBeFalsy();

    const intervalMs = 15 * 60_000;
    let schedule = harness.service.listForUser('T1', 'U1')[0];
    const firstDue = schedule!.nextRunAt!;
    expect(firstDue).toBe(1_000_000 + intervalMs);

    const runs: ScheduledJob[] = [];
    const scheduler = createScheduler({
      service: harness.service,
      run: (job) => {
        runs.push(job);
      },
      onError: () => {},
    });

    // Exactly one hour late still runs.
    harness.setNow(firstDue + MAX_LATE_MS);
    await scheduler.tick();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.scheduledFor).toBe(firstDue);

    schedule = harness.service.listForUser('T1', 'U1')[0];
    const nextDue = schedule!.nextRunAt!;
    expect(nextDue).toBeGreaterThan(firstDue + MAX_LATE_MS);
    expect((nextDue - firstDue) % intervalMs).toBe(0);

    // Over one hour late is skipped, with the schedule advanced past now.
    harness.setNow(nextDue + MAX_LATE_MS + 1);
    await scheduler.tick();
    expect(runs).toHaveLength(1);
    schedule = harness.service.listForUser('T1', 'U1')[0];
    expect(schedule!.nextRunAt!).toBeGreaterThan(nextDue + MAX_LATE_MS + 1);

    harness.setNow(schedule!.nextRunAt!);
    await scheduler.tick();
    expect(runs).toHaveLength(2);
  });

  test('runs one-time schedules once and skips them when late', async () => {
    const harness = scheduleHarness({ now: 2_000_000 });
    const create = getTool(harness.service.tools(), 'create_schedule');
    const runAt = 2_000_000 + 60_000;

    let result = await create.run(
      {
        kind: 'once',
        prompt: 'one off',
        timezone: 'UTC',
        runAt: new Date(runAt).toISOString(),
      },
      toolContext(),
    );
    expect(result.isError).toBeFalsy();

    const runs: ScheduledJob[] = [];
    const scheduler = createScheduler({
      service: harness.service,
      run: (job) => {
        runs.push(job);
      },
      onError: () => {},
    });

    harness.setNow(runAt);
    await scheduler.tick();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.schedule.kind).toBe('once');
    expect(harness.service.listForUser('T1', 'U1')).toHaveLength(0);

    await scheduler.tick();
    expect(runs).toHaveLength(1);

    const lateRunAt = runAt + 120_000;
    result = await create.run(
      {
        kind: 'once',
        prompt: 'late one off',
        timezone: 'UTC',
        runAt: new Date(lateRunAt).toISOString(),
      },
      toolContext(),
    );
    expect(result.isError).toBeFalsy();

    harness.setNow(lateRunAt + MAX_LATE_MS + 1);
    await scheduler.tick();
    expect(runs).toHaveLength(1);
    expect(harness.service.listForUser('T1', 'U1')).toHaveLength(0);
  });

  test('persists claims before running so a restart never runs a job twice', async () => {
    const harness = scheduleHarness({ now: 5_000_000 });
    const create = getTool(harness.service.tools(), 'create_schedule');
    await create.run(
      {
        kind: 'interval',
        prompt: 'durable',
        timezone: 'UTC',
        intervalMinutes: 15,
      },
      toolContext(),
    );
    const schedule = harness.service.listForUser('T1', 'U1')[0]!;
    const due = schedule.nextRunAt!;
    harness.setNow(due);

    // Claim without running simulates a crash after the durable claim.
    const claimed = await harness.service.claimDue();
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.schedule.id).toBe(schedule.id);

    const restarted = createScheduleService({
      filePath: harness.filePath,
      keys: harness.keys,
      now: () => due,
      requestApproval: async () => true,
    });
    expect(restarted.listForUser('T1', 'U1')[0]?.nextRunAt).toBe(due + 15 * 60_000);
    const restartedRuns: ScheduledJob[] = [];
    const restartedScheduler = createScheduler({
      service: restarted,
      run: (job) => {
        restartedRuns.push(job);
      },
      onError: () => {},
    });
    await restartedScheduler.tick();
    expect(restartedRuns).toHaveLength(0);

    const onceAt = due + 60_000;
    const createdOnce = await create.run(
      {
        kind: 'once',
        prompt: 'single',
        timezone: 'UTC',
        runAt: new Date(onceAt).toISOString(),
      },
      toolContext(),
    );
    expect(createdOnce.isError).toBeFalsy();
    harness.setNow(onceAt);
    const claimedOnce = await harness.service.claimDue();
    expect(claimedOnce).toHaveLength(1);

    const restartedAgain = createScheduleService({
      filePath: harness.filePath,
      keys: harness.keys,
      now: () => onceAt,
      requestApproval: async () => true,
    });
    expect(restartedAgain.listForUser('T1', 'U1').map((item) => item.kind)).toEqual([
      'interval',
    ]);
    const againRuns: ScheduledJob[] = [];
    const againScheduler = createScheduler({
      service: restartedAgain,
      run: (job) => {
        againRuns.push(job);
      },
      onError: () => {},
    });
    await againScheduler.tick();
    expect(againRuns).toHaveLength(0);
  });

  test('avoids overlapping runs of the same schedule', async () => {
    const harness = scheduleHarness({ now: 10_000_000 });
    const create = getTool(harness.service.tools(), 'create_schedule');
    await create.run(
      {
        kind: 'interval',
        prompt: 'long',
        timezone: 'UTC',
        intervalMinutes: 15,
      },
      toolContext(),
    );
    const schedule = harness.service.listForUser('T1', 'U1')[0]!;
    const firstDue = schedule.nextRunAt!;
    const secondDue = firstDue + 15 * 60_000;

    let calls = 0;
    let active = 0;
    let maxActive = 0;
    const gates: (() => void)[] = [];
    const scheduler = createScheduler({
      service: harness.service,
      run: () => {
        calls++;
        active++;
        maxActive = Math.max(maxActive, active);
        const { promise, resolve } = Promise.withResolvers<void>();
        gates.push(resolve);
        return promise.finally(() => {
          active--;
        });
      },
      onError: () => {},
    });

    harness.setNow(firstDue);
    await scheduler.tick();
    expect(calls).toBe(1);
    expect(active).toBe(1);
    expect(scheduler.isRunning(schedule.id)).toBe(true);

    harness.setNow(secondDue);
    await scheduler.tick();
    expect(calls).toBe(1);
    expect(active).toBe(1);
    expect(maxActive).toBe(1);

    gates.shift()!();
    await scheduler.waitForIdle();
    expect(scheduler.isRunning(schedule.id)).toBe(false);

    await scheduler.tick();
    expect(calls).toBe(2);
    expect(maxActive).toBe(1);
    gates.shift()!();
    await scheduler.waitForIdle();
  });

  test('stops cleanly, aborting in-flight runs and stopping further ticks', async () => {
    const harness = scheduleHarness({ now: 20_000_000 });
    const create = getTool(harness.service.tools(), 'create_schedule');
    await create.run(
      {
        kind: 'interval',
        prompt: 'stop',
        timezone: 'UTC',
        intervalMinutes: 15,
      },
      toolContext(),
    );
    const schedule = harness.service.listForUser('T1', 'U1')[0]!;
    const due = schedule.nextRunAt!;
    harness.setNow(due);

    const started = Promise.withResolvers<void>();
    let calls = 0;
    let aborted = false;
    let observedSignal: AbortSignal | undefined;
    const scheduler = createScheduler({
      service: harness.service,
      pollIntervalMs: 60_000,
      run: (_job, signal) => {
        calls++;
        observedSignal = signal;
        const { promise, resolve } = Promise.withResolvers<void>();
        signal.addEventListener('abort', () => {
          aborted = true;
          resolve();
        });
        started.resolve();
        return promise;
      },
      onError: () => {},
    });

    scheduler.start();
    await started.promise;

    const context = scheduledRunContext(
      { schedule, scheduledFor: due, claimedAt: due },
      'run-x',
      new AbortController().signal,
    );
    expect(context.scheduled).toBe(true);
    expect(context.userId).toBe('U1');
    expect(context.channelId).toBe('C1');
    expect(context.threadTs).toBe('1700000000.000100');

    await scheduler.stop();
    expect(aborted).toBe(true);
    expect(calls).toBe(1);
    expect(observedSignal?.aborted).toBe(true);

    harness.setNow(due + 30 * 60_000);
    await scheduler.tick();
    expect(calls).toBe(1);
  });

  test('reports runner failures without breaking the scheduler', async () => {
    const harness = scheduleHarness({ now: 30_000_000 });
    const create = getTool(harness.service.tools(), 'create_schedule');
    await create.run(
      {
        kind: 'interval',
        prompt: 'fails',
        timezone: 'UTC',
        intervalMinutes: 15,
      },
      toolContext(),
    );
    const schedule = harness.service.listForUser('T1', 'U1')[0]!;
    harness.setNow(schedule.nextRunAt!);
    const errors: unknown[] = [];
    const scheduler = createScheduler({
      service: harness.service,
      run: () => {
        throw new Error('runner failed');
      },
      onError: (error) => {
        errors.push(error);
      },
    });
    await scheduler.tick();
    await scheduler.waitForIdle();
    expect(errors).toHaveLength(1);
    expect(scheduler.isRunning(schedule.id)).toBe(false);
  });
});
