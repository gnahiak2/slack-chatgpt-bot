import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, loadConfig } from '../src/config';

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);

function baseEnv(): Record<string, string> {
  return {
    SLACK_BOT_TOKEN: 'xoxb-token',
    SLACK_SIGNING_SECRET: 'signing-secret',
    ENCRYPTION_KEYS: `k1:${KEY_A}`,
  };
}

describe('loadConfig', () => {
  test('parses required values and applies defaults', () => {
    const config = loadConfig(baseEnv());
    expect(config.slackBotToken).toBe('xoxb-token');
    expect(config.slackSigningSecret).toBe('signing-secret');
    expect(config.encryptionKeys).toHaveLength(1);
    expect(config.encryptionKeys[0]?.id).toBe('k1');
    expect(config.encryptionKeys[0]?.key).toEqual(Buffer.from(KEY_A, 'hex'));
    expect(config.port).toBe(3000);
    expect(config.dataDir).toBe('./data');
    expect(config.workspacesDir).toBe('./workspaces');
    expect(config.agentStateDir).toBe('./agent-state');
    expect(config.allowedSlackUserIds).toEqual([]);
    expect(config.chatGptLoginUsers).toBeUndefined();
    expect(config.defaultModel).toBeUndefined();
    expect(config.maxConcurrentRuns).toBe(4);
    expect(config.maxRunsPerUser).toBe(1);
    expect(config.runTimeoutMs).toBe(300_000);
    expect(config.containerUidBoundary).toBe(false);
    expect(config.modelPrices).toEqual({});
    expect(config.slackClientId).toBeUndefined();
    expect(config.slackClientSecret).toBeUndefined();
    expect(config.slackOAuthRedirectUrl).toBeUndefined();
  });

  test('accepts optional overrides', () => {
    const config = loadConfig({
      ...baseEnv(),
      PORT: '8080',
      DATA_DIR: '/srv/data',
      WORKSPACES_DIR: '/srv/workspaces',
      AGENT_STATE_DIR: '/srv/agent-state',
      ALLOWED_SLACK_USER_IDS: 'U1, U2,U1',
      DEFAULT_MODEL: 'gpt-5',
      MAX_CONCURRENT_RUNS: '8',
      MAX_RUNS_PER_USER: '3',
      RUN_TIMEOUT_MS: '60000',
    });
    expect(config.port).toBe(8080);
    expect(config.dataDir).toBe('/srv/data');
    expect(config.workspacesDir).toBe('/srv/workspaces');
    expect(config.agentStateDir).toBe('/srv/agent-state');
    expect(config.allowedSlackUserIds).toEqual(['U1', 'U2']);
    expect(config.defaultModel).toBe('gpt-5');
    expect(config.maxConcurrentRuns).toBe(8);
    expect(config.maxRunsPerUser).toBe(3);
    expect(config.runTimeoutMs).toBe(60_000);
  });

  test('parses CHATGPT_LOGIN_USERS as all, a user list, or unset', () => {
    expect(loadConfig(baseEnv()).chatGptLoginUsers).toBeUndefined();
    expect(loadConfig({ ...baseEnv(), CHATGPT_LOGIN_USERS: '' }).chatGptLoginUsers).toBeUndefined();
    expect(loadConfig({ ...baseEnv(), CHATGPT_LOGIN_USERS: 'all' }).chatGptLoginUsers).toBe('all');
    expect(
      loadConfig({ ...baseEnv(), CHATGPT_LOGIN_USERS: 'U1, U2,U1' }).chatGptLoginUsers,
    ).toEqual(['U1', 'U2']);
  });

  test.each(['everyone', 'U1,,U2', 'U1,not a user', 'U1,U2,'])(
    'rejects invalid CHATGPT_LOGIN_USERS value %p',
    (value) => {
      let caught: unknown;
      try {
        loadConfig({ ...baseEnv(), CHATGPT_LOGIN_USERS: value });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConfigError);
      expect((caught as Error).message).toContain('CHATGPT_LOGIN_USERS');
      expect((caught as Error).message).not.toContain(value);
    },
  );

  test('preserves encryption key order and accepts multiple keys', () => {
    const config = loadConfig({ ...baseEnv(), ENCRYPTION_KEYS: `k2:${KEY_B},k1:${KEY_A}` });
    expect(config.encryptionKeys.map((entry) => entry.id)).toEqual(['k2', 'k1']);
    expect(config.encryptionKeys[0]?.key).toEqual(Buffer.from(KEY_B, 'hex'));
    expect(config.encryptionKeys[1]?.key).toEqual(Buffer.from(KEY_A, 'hex'));
  });

  test('reads required secrets from <NAME>_FILE', () => {
    const dir = mkdtempSync(join(tmpdir(), 'config-test-'));
    try {
      const tokenPath = join(dir, 'token');
      const secretPath = join(dir, 'secret');
      const keysPath = join(dir, 'keys');
      writeFileSync(tokenPath, 'file-token\n');
      writeFileSync(secretPath, 'file-secret\n');
      writeFileSync(keysPath, `k1:${KEY_A}\n`);

      const config = loadConfig({
        SLACK_BOT_TOKEN_FILE: tokenPath,
        SLACK_SIGNING_SECRET_FILE: secretPath,
        ENCRYPTION_KEYS_FILE: keysPath,
      });
      expect(config.slackBotToken).toBe('file-token');
      expect(config.slackSigningSecret).toBe('file-secret');
      expect(config.encryptionKeys[0]?.id).toBe('k1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each(['SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET', 'ENCRYPTION_KEYS'])(
    'reports missing %s without a value',
    (name) => {
      const env = baseEnv();
      delete env[name];
      let caught: unknown;
      try {
        loadConfig(env);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConfigError);
      const message = (caught as Error).message;
      expect(message).toContain(name);
      expect(message).not.toContain('xoxb-token');
      expect(message).not.toContain('signing-secret');
      expect(message).not.toContain(KEY_A);
    },
  );

  test('errors for invalid values name the variable and never include the value', () => {
    const badPort = 'secret-port-value';
    let caught: unknown;
    try {
      loadConfig({ ...baseEnv(), PORT: badPort });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as Error).message).toContain('PORT');
    expect((caught as Error).message).not.toContain(badPort);

    const badKey = 'k1:not-a-valid-secret-key';
    caught = undefined;
    try {
      loadConfig({ ...baseEnv(), ENCRYPTION_KEYS: badKey });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as Error).message).toContain('ENCRYPTION_KEYS');
    expect((caught as Error).message).not.toContain('not-a-valid-secret-key');
  });

  test('rejects duplicate encryption key ids', () => {
    expect(() =>
      loadConfig({ ...baseEnv(), ENCRYPTION_KEYS: `k1:${KEY_A},k1:${KEY_B}` }),
    ).toThrow(/ENCRYPTION_KEYS.*duplicate/);
  });

  test('rejects empty ENCRYPTION_KEYS entries', () => {
    expect(() => loadConfig({ ...baseEnv(), ENCRYPTION_KEYS: ' , ' })).toThrow(ConfigError);
  });

  test('errors when a _FILE value cannot be read without leaking the path', () => {
    const missingPath = join(tmpdir(), 'definitely-missing-config-file-12345');
    let caught: unknown;
    try {
      loadConfig({ ...baseEnv(), SLACK_BOT_TOKEN_FILE: missingPath });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as Error).message).toContain('SLACK_BOT_TOKEN_FILE');
    expect((caught as Error).message).not.toContain(missingPath);
  });

  test('rejects invalid numeric ranges', () => {
    expect(() => loadConfig({ ...baseEnv(), PORT: '0' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...baseEnv(), PORT: '70000' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...baseEnv(), MAX_CONCURRENT_RUNS: '0' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...baseEnv(), MAX_RUNS_PER_USER: '-1' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...baseEnv(), RUN_TIMEOUT_MS: '1.5' })).toThrow(ConfigError);
  });

  test('rejects malformed allowed user ids', () => {
    expect(() => loadConfig({ ...baseEnv(), ALLOWED_SLACK_USER_IDS: 'U1,bad id' })).toThrow(
      ConfigError,
    );
  });
  test('accepts Slack OAuth settings only as a complete set', () => {
    const oauth = {
      SLACK_CLIENT_ID: 'client-id-value',
      SLACK_CLIENT_SECRET: 'client-secret-value',
      SLACK_OAUTH_REDIRECT_URL: 'https://example.com/slack/oauth/callback',
    };
    const config = loadConfig({ ...baseEnv(), ...oauth });
    expect(config.slackClientId).toBe('client-id-value');
    expect(config.slackClientSecret).toBe('client-secret-value');
    expect(config.slackOAuthRedirectUrl).toBe('https://example.com/slack/oauth/callback');

    const partial = { ...baseEnv(), SLACK_CLIENT_ID: 'client-id-value' };
    let caught: unknown;
    try {
      loadConfig(partial);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    const message = (caught as Error).message;
    expect(message).toContain('SLACK_CLIENT_SECRET');
    expect(message).not.toContain('client-id-value');

    expect(() =>
      loadConfig({
        ...baseEnv(),
        ...oauth,
        SLACK_OAUTH_REDIRECT_URL: 'not-a-url',
      }),
    ).toThrow(ConfigError);
  });

  test('reads the Slack client secret from _FILE', () => {
    const dir = mkdtempSync(join(tmpdir(), 'config-test-'));
    try {
      const secretPath = join(dir, 'client-secret');
      writeFileSync(secretPath, 'file-client-secret\n');
      const config = loadConfig({
        ...baseEnv(),
        SLACK_CLIENT_ID: 'client-id-value',
        SLACK_CLIENT_SECRET_FILE: secretPath,
        SLACK_OAUTH_REDIRECT_URL: 'https://example.com/slack/oauth/callback',
      });
      expect(config.slackClientSecret).toBe('file-client-secret');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('parses CONTAINER_UID_BOUNDARY and MODEL_PRICES', () => {
    const config = loadConfig({
      ...baseEnv(),
      CONTAINER_UID_BOUNDARY: 'true',
      MODEL_PRICES: JSON.stringify({
        'gpt-test': { inputPerMillionUsd: 2, outputPerMillionUsd: 8 },
        'gpt-cached': {
          inputPerMillionUsd: 1,
          cachedInputPerMillionUsd: 0.25,
          outputPerMillionUsd: 4,
        },
      }),
    });
    expect(config.containerUidBoundary).toBe(true);
    expect(config.modelPrices['gpt-test']).toEqual({
      inputPerMillionUsd: 2,
      cachedInputPerMillionUsd: 2,
      outputPerMillionUsd: 8,
    });
    expect(config.modelPrices['gpt-cached']).toEqual({
      inputPerMillionUsd: 1,
      cachedInputPerMillionUsd: 0.25,
      outputPerMillionUsd: 4,
    });

    expect(loadConfig({ ...baseEnv(), CONTAINER_UID_BOUNDARY: 'false' }).containerUidBoundary).toBe(
      false,
    );
    expect(() => loadConfig({ ...baseEnv(), CONTAINER_UID_BOUNDARY: 'maybe' })).toThrow(
      ConfigError,
    );
    const badPrices = '{"gpt-test":{"inputPerMillionUsd":-1,"outputPerMillionUsd":2}}';
    let caught: unknown;
    try {
      loadConfig({ ...baseEnv(), MODEL_PRICES: badPrices });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as Error).message).toContain('MODEL_PRICES');
    expect((caught as Error).message).not.toContain('gpt-test');
    expect(() => loadConfig({ ...baseEnv(), MODEL_PRICES: 'not json' })).toThrow(ConfigError);
  });
});
