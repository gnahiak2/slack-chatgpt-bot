import { describe, expect, test } from 'bun:test';
import type { AgentEvent } from '../src/contracts';
import {
  chunkMrkdwn,
  createSecretRedactor,
  markdownToMrkdwn,
  neutralizeMentions,
  redactSecrets,
} from '../src/slack/format';
import {
  createLiveReply,
  SLACK_BLOCK_LIMIT,
  STOP_ACTION_ID,
  type SlackApi,
  type SlackApiResult,
  type SlackBlock,
  type SlackPostMessageArgs,
  type SlackUpdateArgs,
} from '../src/slack/live';

type PostHandler = (
  args: SlackPostMessageArgs,
) => SlackApiResult | Promise<SlackApiResult>;
type UpdateHandler = (
  args: SlackUpdateArgs,
) => SlackApiResult | Promise<SlackApiResult>;

class FakeSlack {
  readonly postCalls: SlackPostMessageArgs[] = [];
  readonly updateCalls: SlackUpdateArgs[] = [];
  private nextTs = 100;
  postHandler: PostHandler = () => ({ ok: true, ts: String(++this.nextTs) });
  updateHandler: UpdateHandler = () => ({ ok: true });

  readonly api: SlackApi = {
    chat: {
      postMessage: async (args: SlackPostMessageArgs) => {
        this.postCalls.push(args);
        return await this.postHandler(args);
      },
      update: async (args: SlackUpdateArgs) => {
        this.updateCalls.push(args);
        return await this.updateHandler(args);
      },
    },
  };
}

type ControlledStream = {
  iterable: AsyncIterable<AgentEvent>;
  push(event: AgentEvent): void;
  end(): void;
  returned: boolean;
};

function createControlledStream(): ControlledStream {
  const queue: AgentEvent[] = [];
  let pending: ReturnType<
    typeof Promise.withResolvers<IteratorResult<AgentEvent>>
  > | null = null;
  let ended = false;

  const settle = () => {
    if (!pending) return;
    if (queue.length > 0) {
      const event = queue.shift();
      if (event !== undefined) {
        const current = pending;
        pending = null;
        current.resolve({ value: event, done: false });
        return;
      }
    }
    if (ended) {
      const current = pending;
      pending = null;
      current.resolve({ value: undefined, done: true });
    }
  };

  const stream: ControlledStream = {
    returned: false,
    iterable: {
      [Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
        return {
          next() {
            if (queue.length > 0) {
              const event = queue.shift();
              if (event !== undefined) {
                return Promise.resolve({ value: event, done: false });
              }
            }
            if (ended) {
              return Promise.resolve({ value: undefined, done: true });
            }
            pending = Promise.withResolvers<IteratorResult<AgentEvent>>();
            return pending.promise;
          },
          return() {
            ended = true;
            stream.returned = true;
            queue.length = 0;
            settle();
            return Promise.resolve({ value: undefined, done: true });
          },
        };
      },
    },
    push(event) {
      if (ended) return;
      queue.push(event);
      settle();
    },
    end() {
      ended = true;
      settle();
    },
  };
  return stream;
}

async function flushMicrotasks(count = 30): Promise<void> {
  for (let i = 0; i < count; i++) {
    await Promise.resolve();
  }
}

type RawAction = {
  action_id?: unknown;
  value?: unknown;
  text?: { text?: unknown };
};

function blockTexts(blocks: readonly SlackBlock[] | undefined): string[] {
  const out: string[] = [];
  for (const block of blocks ?? []) {
    if (block.type === 'section') {
      const text = block.text;
      if (text && typeof text === 'object' && 'text' in text) {
        const value = (text as { text?: unknown }).text;
        if (typeof value === 'string') out.push(value);
      }
    } else if (block.type === 'context') {
      const elements = block.elements;
      if (Array.isArray(elements)) {
        for (const element of elements) {
          if (element && typeof element === 'object') {
            const value = (element as { text?: unknown }).text;
            if (typeof value === 'string') out.push(value);
          }
        }
      }
    } else if (block.type === 'actions') {
      const elements = block.elements;
      if (Array.isArray(elements)) {
        for (const raw of elements as RawAction[]) {
          const id = typeof raw.action_id === 'string' ? raw.action_id : '';
          const value = typeof raw.value === 'string' ? raw.value : '';
          out.push(`action:${id}:${value}`);
        }
      }
    }
  }
  return out;
}

function hasStopButton(blocks: readonly SlackBlock[] | undefined): boolean {
  for (const block of blocks ?? []) {
    if (block.type !== 'actions' || !Array.isArray(block.elements)) continue;
    for (const raw of block.elements as RawAction[]) {
      if (raw.action_id === STOP_ACTION_ID) return true;
    }
  }
  return false;
}

function fakeClock(start = 1000) {
  let current = start;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => current,
    set: (value: number) => {
      current = value;
    },
    sleep: async (ms: number) => {
      sleeps.push(ms);
      current += ms;
    },
  };
}

function makeEvents(events: readonly AgentEvent[]): AsyncIterable<AgentEvent> {
  return (async function* () {
    for (const event of events) {
      yield event;
    }
  })();
}

describe('format: markdown, mentions, redaction, chunking', () => {
  test('converts markdown to Slack mrkdwn structures', () => {
    const md = [
      '# Heading',
      '',
      'Some **bold**, *italic*, ~~gone~~ and `code <x>` plus [docs](https://example.com/a?x=1&y=2).',
      '',
      '- first',
      '  - nested',
      '- [x] done item',
      '1. one',
      '',
      '> quoted text',
      '',
      '| Name | Value |',
      '| --- | --- |',
      '| alpha | 1 |',
      '',
      '```ts',
      'const x = 1 < 2;',
      '```',
    ].join('\n');

    const out = markdownToMrkdwn(md);
    expect(out).toContain('*Heading*');
    expect(out).toContain(
      'Some *bold*, _italic_, ~gone~ and `code <x>` plus <https://example.com/a?x=1&amp;y=2|docs>.',
    );
    expect(out).toContain('• first');
    expect(out).toContain('  • nested');
    expect(out).toContain('☑ done item');
    expect(out).toContain('1. one');
    expect(out).toContain('> quoted text');
    expect(out).toContain(
      '```\n| Name | Value |\n| --- | --- |\n| alpha | 1 |\n```',
    );
    expect(out).toContain('```\nconst x = 1 < 2;\n```');
  });

  test('neutralises broadcast and user-group mentions', () => {
    const input =
      'Hi <!channel> <!here> <!everyone> <!subteam^S123|@eng> and <@U99>';
    const out = markdownToMrkdwn(input);
    expect(out).not.toMatch(/<!(?:channel|here|everyone|subteam)/);
    expect(out).toContain('&lt;!channel&gt;');
    expect(out).toContain('&lt;!here&gt;');
    expect(out).toContain('&lt;!everyone&gt;');
    expect(out).toContain('&lt;!subteam^S123|@eng&gt;');
    expect(out).toContain('&lt;@U99&gt;');
    expect(neutralizeMentions('<!channel> ok')).toBe('&lt;!channel&gt; ok');
  });

  test('redacts built-in secret patterns and supplied exact values', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLWFici1jZGU';
    const text = [
      'slack xoxb-1234-5678',
      'openai sk-proj-abcdef123456',
      'auth Bearer abc.def.ghi',
      `jwt ${jwt}`,
      'custom my-very-secret',
    ].join(' ');
    const out = redactSecrets(text, ['my-very-secret']);
    expect(out).not.toContain('xoxb-');
    expect(out).not.toContain('1234-5678');
    expect(out).not.toContain('sk-proj');
    expect(out).not.toContain('abc.def.ghi');
    expect(out).not.toContain('eyJ');
    expect(out).not.toContain('my-very-secret');
    expect(out).toContain('Bearer [REDACTED]');
    expect(out.match(/\[REDACTED\]/g)?.length).toBe(5);
  });

  test('streaming redactor handles secrets split at every delta boundary', () => {
    const cases: Array<{ secret: string; expected: string }> = [
      { secret: 'xoxb-1234-5678', expected: '[REDACTED]' },
      { secret: 'xoxe.xoxp-1-abcdef123', expected: '[REDACTED]' },
      { secret: 'sk-proj-abcdef123456', expected: '[REDACTED]' },
      { secret: 'Bearer abc.def.ghi', expected: 'Bearer [REDACTED]' },
      {
        secret: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2ln',
        expected: '[REDACTED]',
      },
      { secret: 'custom-secret-xyz', expected: '[REDACTED]' },
    ];
    for (const { secret, expected } of cases) {
      const text = `left ${secret} right`;
      for (let split = 1; split < text.length; split++) {
        const redactor = createSecretRedactor({
          secrets: ['custom-secret-xyz'],
        });
        const out =
          redactor.push(text.slice(0, split)) +
          redactor.push(text.slice(split)) +
          redactor.flush();
        expect(out).toBe(`left ${expected} right`);
      }
    }
  });

  test('streaming redactor emits safe prefixes without leaking partial secrets', () => {
    const redactor = createSecretRedactor({ secrets: ['custom-secret-xyz'] });
    const first = redactor.push('before custom-sec');
    expect(first).toBe('before ');
    const second = redactor.push('ret-xyz after');
    expect(second).toBe('[REDACTED] after');
    expect(redactor.flush()).toBe('');

    const bearer = createSecretRedactor();
    expect(bearer.push('token Bea')).toBe('token ');
    expect(bearer.push('rer abc.def')).toBe('');
    expect(bearer.push(' end')).toBe('Bearer [REDACTED] end');
    expect(bearer.flush()).toBe('');
  });

  test('redacts shared credential formats and PEM blocks in final output', () => {
    const pem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAsecretbody',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');
    const text = [
      'aws AKIAIOSFODNN7EXAMPLE',
      'github ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      'pat github_pat_abcdefghijklmnopqrstuvwxyz012345',
      'url https://user:pass@example.com/path',
      'query https://example.com/?api_key=SECRET123',
      `pem ${pem} trailing`,
    ].join(' ');
    const out = redactSecrets(text);
    expect(out).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(out).not.toContain('ghp_');
    expect(out).not.toContain('github_pat_');
    expect(out).not.toContain('user:pass');
    expect(out).not.toContain('SECRET123');
    expect(out).not.toContain('MIIEowIBAAKCAQEAsecretbody');
    expect(out).toContain('aws [REDACTED]');
    expect(out).toContain('github [REDACTED]');
    expect(out).toContain('https://[REDACTED]@example.com/path');
    expect(out).toContain('?api_key=[REDACTED]');
    expect(out).toContain('trailing');
  });

  test('streaming redactor handles split shared credentials including PEM blocks', () => {
    const pem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAsecretbody',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');
    const cases: Array<{ secret: string; expected: string }> = [
      { secret: 'AKIAIOSFODNN7EXAMPLE', expected: '[REDACTED]' },
      { secret: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', expected: '[REDACTED]' },
      { secret: 'github_pat_abcdefghijklmnopqrstuvwxyz012345', expected: '[REDACTED]' },
      { secret: 'https://user:pass@host', expected: 'https://[REDACTED]@host' },
      { secret: 'https://host/?api_key=abc123', expected: 'https://host/?api_key=[REDACTED]' },
      { secret: pem, expected: '[REDACTED]' },
    ];
    for (const { secret, expected } of cases) {
      const text = `left ${secret} right`;
      for (let split = 1; split < text.length; split += 1) {
        const redactor = createSecretRedactor();
        const out =
          redactor.push(text.slice(0, split)) +
          redactor.push(text.slice(split)) +
          redactor.flush();
        expect(out).toBe(`left ${expected} right`);
      }
    }
  });

  test('streaming redactor releases ordinary text promptly and redacts unclosed PEM', () => {
    const redactor = createSecretRedactor();
    expect(redactor.push('ordinary -----BEGIN RSA')).toBe('ordinary ');
    expect(redactor.push('\nnot a key')).toBe('-----BEGIN RSA\nnot a key');
    expect(redactor.flush()).toBe('');

    const hyphen = createSecretRedactor();
    expect(hyphen.push('text -')).toBe('text ');
    expect(hyphen.push('done')).toBe('-done');
    expect(hyphen.flush()).toBe('');

    const url = createSecretRedactor();
    expect(url.push('see https://example.com/path ')).toBe('see https://example.com/path ');
    expect(url.flush()).toBe('');

    const unclosed = createSecretRedactor();
    expect(unclosed.push('before -----BEGIN RSA PRIVATE KEY-----\nMIIEow')).toBe(
      'before [REDACTED]',
    );
    expect(unclosed.flush()).toBe('');
  });

  test('chunks long fenced output without breaking or exceeding limits', () => {
    const lines = Array.from(
      { length: 500 },
      (_, index) => `line-${String(index).padStart(3, '0')} = ${index};`,
    );
    const markdown = `Intro\n\n\`\`\`ts\n${lines.join('\n')}\n\`\`\`\n\nOutro`;
    const mrkdwn = markdownToMrkdwn(markdown);
    const chunks = chunkMrkdwn(mrkdwn);
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(3000);
      const fences = chunk.match(/^```/gm) ?? [];
      expect(fences.length % 2).toBe(0);
    }
    const joined = chunks.join('\n');
    for (const line of lines) {
      expect(joined).toContain(line);
    }
    expect(joined).toContain('Intro');
    expect(joined).toContain('Outro');
  });

  test('splits a single long fenced line with balanced fences', () => {
    const code = 'x'.repeat(2000);
    const chunks = chunkMrkdwn(`\`\`\`\n${code}\n\`\`\``, 120);
    expect(chunks.length).toBeGreaterThan(10);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(120);
      const fences = chunk.match(/^```/gm) ?? [];
      expect(fences.length % 2).toBe(0);
    }
    const xCount = chunks
      .map((chunk) => chunk.replace(/```/g, '').replace(/\n/g, ''))
      .join('').length;
    expect(xCount).toBe(2000);
  });
});

describe('live reply', () => {
  test('streams a plain answer with no plan and a final footer', async () => {
    const slack = new FakeSlack();
    const clock = fakeClock(1000);
    let setClock: ((value: number) => void) | undefined;
    setClock = clock.set;
    const reply = createLiveReply({
      client: slack.api,
      channel: 'C1',
      threadTs: '111.222',
      requesterId: 'U_REQ',
      runId: 'run-1',
      model: 'gpt-test',
      now: clock.now,
      sleep: clock.sleep,
      minEditIntervalMs: 0,
    });

    const events = (async function* (): AsyncIterable<AgentEvent> {
      yield { type: 'text_delta', text: 'Hello **world**' };
      setClock?.(3500);
      yield { type: 'usage', inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 };
      yield { type: 'done', finalText: 'Hello **world**' };
    })();

    const result = await reply.consume(events);
    expect(result.status).toBe('done');
    expect(result.delivered).toBe(true);
    expect(result.finalText).toBe('Hello **world**');
    expect(result.durationMs).toBe(2500);
    expect(result.model).toBe('gpt-test');

    expect(slack.postCalls).toHaveLength(1);
    expect(slack.postCalls[0]?.thread_ts).toBe('111.222');
    expect(slack.postCalls[0]?.channel).toBe('C1');
    expect(hasStopButton(slack.postCalls[0]?.blocks)).toBe(true);
    expect(
      blockTexts(slack.postCalls[0]?.blocks).some((text) =>
        text.includes(STOP_ACTION_ID),
      ),
    ).toBe(true);

    const final = slack.updateCalls.at(-1);
    expect(final).toBeDefined();
    expect(final?.ts).toBe('101');
    expect(hasStopButton(final?.blocks)).toBe(false);
    const texts = blockTexts(final?.blocks);
    expect(texts.some((text) => text.includes('*Plan*'))).toBe(false);
    expect(texts.some((text) => text.includes('*Tools*'))).toBe(false);
    expect(texts.some((text) => text.includes('Hello *world*'))).toBe(true);
    const footer = texts.find((text) =>
      text.includes('Done') && text.includes('2.5s'),
    );
    expect(footer).toContain('Done');
    expect(footer).toContain('2.5s');
    expect(footer).toContain('ChatGPT (gpt-test)');
    expect(footer).toContain('Tokens: 100 in / 20 out');
    expect(reply.requestStop('U_REQ')).toBe(false);
  });

  test('renders plan steps, nested tool lines, status and estimated cost', async () => {
    const slack = new FakeSlack();
    const clock = fakeClock(1000);
    const reply = createLiveReply({
      client: slack.api,
      channel: 'C1',
      threadTs: '1.1',
      requesterId: 'U_REQ',
      runId: 'run-plan',
      model: 'gpt-5.1',
      now: clock.now,
      sleep: clock.sleep,
      minEditIntervalMs: 0,
      pricing: {
        inputPerMillionUsd: 2,
        cachedInputPerMillionUsd: 0.5,
        outputPerMillionUsd: 4,
      },
    });

    const events = makeEvents([
      {
        type: 'plan',
        steps: [
          { text: 'Read the files', status: 'done' },
          { text: 'Search for symbols', status: 'active' },
          { text: 'Summarise', status: 'pending' },
        ],
      },
      { type: 'status', text: 'Searching **docs**' },
      { type: 'tool_start', id: 't1', name: 'read', label: 'Read file' },
      {
        type: 'tool_start',
        id: 't2',
        parentId: 't1',
        name: 'grep',
        label: 'Search inside file',
      },
      { type: 'tool_end', id: 't2', ok: true, detail: '3 matches' },
      { type: 'tool_end', id: 't1', ok: false },
      { type: 'text_delta', text: 'Result' },
      { type: 'usage', inputTokens: 1000, cachedInputTokens: 400, outputTokens: 500 },
      { type: 'done', finalText: 'Result' },
    ]);

    const result = await reply.consume(events);
    expect(result.status).toBe('done');
    expect(result.estimatedCostUsd).toBeCloseTo(0.0034, 8);

    const final = slack.updateCalls.at(-1);
    const texts = blockTexts(final?.blocks);
    const plan = texts.find((text) => text.includes('*Plan*'));
    expect(plan).toBeDefined();
    expect(plan).toContain('1. ✅ Read the files');
    expect(plan).toContain('2. 🔄 Search for symbols');
    expect(plan).toContain('3. ⬜ Summarise');

    const tools = texts.find((text) => text.includes('*Tools*'));
    expect(tools).toBeDefined();
    expect(tools).toContain('  ↳ ✅ Search inside file — 3 matches');
    expect(tools).toContain('❌ Read file');

    const footer = texts.find((text) => text.includes('Done'));
    expect(footer).toContain('ChatGPT (gpt-5.1)');
    expect(footer).toContain('Tokens: 1,000 in (400 cached) / 500 out');
    expect(footer).toContain('~$0.0034');
  });

  test('honours 429 Retry-After before retrying the final edit', async () => {
    const slack = new FakeSlack();
    const clock = fakeClock();
    let updates = 0;
    slack.updateHandler = () => {
      updates++;
      if (updates === 1) {
        return {
          ok: false,
          error: 'ratelimited',
          headers: { 'retry-after': '2' },
        };
      }
      return { ok: true };
    };
    const reply = createLiveReply({
      client: slack.api,
      channel: 'C1',
      threadTs: '1.1',
      requesterId: 'U_REQ',
      runId: 'run-rate',
      now: clock.now,
      sleep: clock.sleep,
      minEditIntervalMs: 0,
    });

    const result = await reply.consume(
      makeEvents([
        { type: 'text_delta', text: 'answer' },
        { type: 'done', finalText: 'answer' },
      ]),
    );

    expect(result.status).toBe('done');
    expect(result.delivered).toBe(true);
    expect(clock.sleeps).toContain(2000);
    expect(slack.updateCalls.length).toBe(2);
    const finalTexts = blockTexts(slack.updateCalls.at(-1)?.blocks);
    expect(finalTexts.some((text) => text.includes('answer'))).toBe(true);
    expect(hasStopButton(slack.updateCalls.at(-1)?.blocks)).toBe(false);
  });

  test('honours a thrown 429-style rate limit error', async () => {
    const slack = new FakeSlack();
    const clock = fakeClock();
    let updates = 0;
    slack.updateHandler = () => {
      updates++;
      if (updates === 1) {
        throw {
          code: 'slack_webapi_rate_limited_error',
          data: {
            error: 'ratelimited',
            response_metadata: { retry_after: 1 },
          },
        };
      }
      return { ok: true };
    };
    const reply = createLiveReply({
      client: slack.api,
      channel: 'C1',
      threadTs: '1.1',
      requesterId: 'U_REQ',
      runId: 'run-rate-throw',
      now: clock.now,
      sleep: clock.sleep,
      minEditIntervalMs: 0,
    });

    const result = await reply.consume(
      makeEvents([{ type: 'done', finalText: 'done' }]),
    );
    expect(result.status).toBe('done');
    expect(clock.sleeps).toContain(1000);
    expect(slack.updateCalls.length).toBe(2);
  });

  test('only the requester can stop a run', async () => {
    const slack = new FakeSlack();
    const clock = fakeClock();
    const stream = createControlledStream();
    const reply = createLiveReply({
      client: slack.api,
      channel: 'C1',
      threadTs: '1.1',
      requesterId: 'U_REQ',
      runId: 'run-stop',
      now: clock.now,
      sleep: clock.sleep,
      minEditIntervalMs: 0,
    });

    const pending = reply.consume(stream.iterable);
    await flushMicrotasks();
    stream.push({ type: 'status', text: 'Working on it' });
    await flushMicrotasks();

    expect(reply.requestStop('U_OTHER')).toBe(false);
    expect(reply.signal.aborted).toBe(false);
    expect(stream.returned).toBe(false);
    await flushMicrotasks();
    expect(reply.requestStop('U_REQ')).toBe(true);
    expect(reply.requestStop('U_REQ')).toBe(false);

    const result = await pending;
    expect(result.status).toBe('cancelled');
    expect(result.outcome).toBe('cancelled');
    expect(stream.returned).toBe(true);
    expect(reply.signal.aborted).toBe(true);

    const final = slack.updateCalls.at(-1);
    expect(hasStopButton(final?.blocks)).toBe(false);
    const texts = blockTexts(final?.blocks);
    expect(texts.some((text) => text.includes('Stopped'))).toBe(true);
  });

  test('finalises after an error event', async () => {
    const slack = new FakeSlack();
    const clock = fakeClock();
    const reply = createLiveReply({
      client: slack.api,
      channel: 'C1',
      threadTs: '1.1',
      requesterId: 'U_REQ',
      runId: 'run-err',
      now: clock.now,
      sleep: clock.sleep,
      minEditIntervalMs: 0,
    });

    const result = await reply.consume(
      makeEvents([
        { type: 'text_delta', text: 'partial ' },
        { type: 'error', code: 'auth', message: 'invalid credential' },
      ]),
    );
    expect(result.status).toBe('error');
    expect(result.outcome).toBe('error');
    expect(result.errorCode).toBe('auth');
    expect(result.errorMessage).toContain('invalid credential');
    expect(result.delivered).toBe(true);
    expect(result.finalText).toContain('partial');

    const final = slack.updateCalls.at(-1);
    expect(hasStopButton(final?.blocks)).toBe(false);
    const texts = blockTexts(final?.blocks);
    expect(texts.some((text) => text.includes('partial'))).toBe(true);
    expect(texts.some((text) => text.includes('Error: invalid credential'))).toBe(
      true,
    );
    expect(reply.requestStop('U_REQ')).toBe(false);
  });

  test('finalises after cancellation event and flushes held redactor text', async () => {
    const slack = new FakeSlack();
    const clock = fakeClock();
    const reply = createLiveReply({
      client: slack.api,
      channel: 'C1',
      threadTs: '1.1',
      requesterId: 'U_REQ',
      runId: 'run-cancel-event',
      secrets: ['custom-secret-xyz'],
      now: clock.now,
      sleep: clock.sleep,
      minEditIntervalMs: 0,
    });

    const result = await reply.consume(
      makeEvents([
        { type: 'text_delta', text: 'wait custom-sec' },
        { type: 'text_delta', text: 'ret-xyz now' },
        { type: 'error', code: 'cancelled', message: 'cancelled' },
      ]),
    );
    expect(result.status).toBe('cancelled');
    expect(result.finalText).not.toContain('custom-sec');
    expect(result.finalText).not.toContain('ret-xyz');
    expect(result.finalText).toBe('wait [REDACTED] now');
    const final = slack.updateCalls.at(-1);
    expect(hasStopButton(final?.blocks)).toBe(false);
  });

  test('finalises when Slack updates fail by falling back to a new message', async () => {
    const slack = new FakeSlack();
    const clock = fakeClock();
    slack.updateHandler = () => {
      throw new Error('message_not_found');
    };
    const reply = createLiveReply({
      client: slack.api,
      channel: 'C1',
      threadTs: '1.1',
      requesterId: 'U_REQ',
      runId: 'run-slack-fallback',
      now: clock.now,
      sleep: clock.sleep,
      minEditIntervalMs: 0,
    });

    const result = await reply.consume(
      makeEvents([
        { type: 'text_delta', text: 'fallback answer' },
        { type: 'done', finalText: 'fallback answer' },
      ]),
    );
    expect(result.status).toBe('done');
    expect(result.delivered).toBe(true);
    expect(result.slackError).toBeUndefined();
    expect(slack.postCalls.length).toBeGreaterThanOrEqual(2);
    const fallbackPost = slack.postCalls.at(-1);
    const texts = blockTexts(fallbackPost?.blocks);
    expect(texts.some((text) => text.includes('fallback answer'))).toBe(true);
    expect(hasStopButton(fallbackPost?.blocks)).toBe(false);
  });

  test('finalises with slack_failed when Slack is completely unavailable', async () => {
    const slack = new FakeSlack();
    const clock = fakeClock();
    slack.postHandler = () => {
      throw new Error('channel_not_found');
    };
    slack.updateHandler = () => {
      throw new Error('channel_not_found');
    };
    const reply = createLiveReply({
      client: slack.api,
      channel: 'C1',
      threadTs: '1.1',
      requesterId: 'U_REQ',
      runId: 'run-slack-fail',
      now: clock.now,
      sleep: clock.sleep,
      minEditIntervalMs: 0,
    });

    const result = await reply.consume(
      makeEvents([
        { type: 'text_delta', text: 'still computed' },
        { type: 'done', finalText: 'still computed' },
      ]),
    );
    expect(result.status).toBe('slack_failed');
    expect(result.outcome).toBe('done');
    expect(result.delivered).toBe(false);
    expect(result.slackError).toContain('channel_not_found');
    expect(result.finalText).toBe('still computed');
    expect(reply.requestStop('U_REQ')).toBe(false);
  });

  test('throttles streaming edits and coalesces deltas', async () => {
    const slack = new FakeSlack();
    const clock = fakeClock(1000);
    const reply = createLiveReply({
      client: slack.api,
      channel: 'C1',
      threadTs: '1.1',
      requesterId: 'U_REQ',
      runId: 'run-throttle',
      now: clock.now,
      sleep: clock.sleep,
      minEditIntervalMs: 800,
    });

    const events = (async function* (): AsyncIterable<AgentEvent> {
      yield { type: 'text_delta', text: 'a' };
      yield { type: 'text_delta', text: 'b' };
      await Promise.resolve();
      yield { type: 'text_delta', text: 'c' };
      yield { type: 'done', finalText: 'abc' };
    })();

    const result = await reply.consume(events);
    expect(result.status).toBe('done');
    expect(clock.sleeps.some((ms) => ms > 0 && ms <= 800)).toBe(true);
    expect(slack.updateCalls.length).toBeLessThanOrEqual(3);
    const finalTexts = blockTexts(slack.updateCalls.at(-1)?.blocks);
    expect(finalTexts.some((text) => text.includes('abc'))).toBe(true);
  });

  test('respects slack block and section limits for long answers', async () => {
    const slack = new FakeSlack();
    const clock = fakeClock();
    const lines = Array.from({ length: 80 }, (_, index) => `para-${index}-${'z'.repeat(70)}`);
    const answer = lines.join('\n\n');
    const reply = createLiveReply({
      client: slack.api,
      channel: 'C1',
      threadTs: '1.1',
      requesterId: 'U_REQ',
      runId: 'run-long',
      maxMessageLength: 100,
      now: clock.now,
      sleep: clock.sleep,
      minEditIntervalMs: 0,
    });

    const result = await reply.consume(
      makeEvents([{ type: 'done', finalText: answer }]),
    );
    expect(result.status).toBe('done');
    expect(result.delivered).toBe(true);
    expect(slack.postCalls.length).toBeGreaterThan(1);
    const allCalls = [
      ...slack.postCalls.map((call) => call.blocks),
      ...slack.updateCalls.map((call) => call.blocks),
    ];
    for (const blocks of allCalls) {
      expect((blocks ?? []).length).toBeLessThanOrEqual(SLACK_BLOCK_LIMIT);
      for (const text of blockTexts(blocks)) {
        expect(text.length).toBeLessThanOrEqual(3000);
      }
    }
  });
});
