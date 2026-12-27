import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SLASH_COMMANDS } from '../src/commands';
import { SLACK_ACCOUNT_SCOPES } from '../src/slack/account';

type SlashCommand = {
  command?: unknown;
  url?: unknown;
};

type Manifest = {
  display_information?: { name?: unknown };
  features?: {
    app_home?: { home_tab_enabled?: unknown };
    slash_commands?: SlashCommand[];
  };
  oauth_config?: {
    redirect_urls?: unknown;
    scopes?: { bot?: unknown; user?: unknown };
  };
  settings?: {
    event_subscriptions?: { request_url?: unknown; bot_events?: unknown };
    interactivity?: { is_enabled?: unknown; request_url?: unknown };
    is_mcp_enabled?: unknown;
    socket_mode_enabled?: unknown;
  };
};

const manifestPath = join(import.meta.dir, '..', 'slack-manifest.yaml');
const manifest = Bun.YAML.parse(readFileSync(manifestPath, 'utf8')) as Manifest;

const REQUEST_URL = 'https://example.com/slack/events';
const OAUTH_REDIRECT_URL = 'https://example.com/slack/oauth/callback';

// Derived from the Slack Web API calls and event handlers under src/:
// chat.postMessage/chat.update/views.open/views.publish -> chat:write;
// conversations.info/list/members -> channels:read, groups:read, im:read;
// conversations.history/replies -> channels:history, groups:history,
// im:history; users.info -> users:read; files.uploadV2 -> files:write;
// attachment downloads from url_private -> files:read; reactions.add ->
// reactions:write; reaction_added event -> reactions:read; app_mention event ->
// app_mentions:read.
const REQUIRED_BOT_SCOPES = [
  'app_mentions:read',
  'channels:history',
  'channels:read',
  'chat:write',
  'files:read',
  'files:write',
  'groups:history',
  'groups:read',
  'im:history',
  'im:read',
  'reactions:read',
  'reactions:write',
  'users:read',
].sort();

// Home tab -> app_home_opened; mentions -> app_mention; DMs, public and
// private channel participation -> message.im, message.channels,
// message.groups; thumbs-down mute -> reaction_added.
const REQUIRED_BOT_EVENTS = [
  'app_home_opened',
  'app_mention',
  'message.channels',
  'message.groups',
  'message.im',
  'reaction_added',
].sort();

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) {
    throw new Error('Expected an array of strings in the manifest');
  }
  return value;
}

describe('slack-manifest.yaml', () => {
  test('names the app ChatGPT and enables the Home tab', () => {
    expect(manifest.display_information?.name).toBe('ChatGPT');
    expect(manifest.features?.app_home?.home_tab_enabled).toBe(true);
  });

  test('uses signed HTTP request URLs and disables Socket Mode', () => {
    expect(manifest.settings?.socket_mode_enabled).toBe(false);
    expect(manifest.settings?.event_subscriptions?.request_url).toBe(REQUEST_URL);
    expect(manifest.settings?.interactivity?.is_enabled).toBe(true);
    expect(manifest.settings?.interactivity?.request_url).toBe(REQUEST_URL);
  });

  test('slash commands match SLASH_COMMANDS in src/commands.ts', () => {
    const commands = manifest.features?.slash_commands;
    expect(Array.isArray(commands)).toBe(true);
    const entries = commands ?? [];
    expect(entries.map((entry) => entry.command)).toEqual(
      SLASH_COMMANDS.map((name) => `/${name}`),
    );
    for (const entry of entries) {
      expect(entry.url).toBe(REQUEST_URL);
    }
  });

  test('declares exactly the required bot scopes', () => {
    const scopes = asStringArray(manifest.oauth_config?.scopes?.bot).sort();
    expect(scopes).toEqual(REQUIRED_BOT_SCOPES);
  });

  test('declares exactly the Slack account user scopes used by OAuth', () => {
    const scopes = asStringArray(manifest.oauth_config?.scopes?.user).sort();
    expect(scopes).toEqual([...SLACK_ACCOUNT_SCOPES].sort());
  });

  test('registers the OAuth redirect URL and enables the hosted MCP server', () => {
    expect(manifest.oauth_config?.redirect_urls).toEqual([OAUTH_REDIRECT_URL]);
    expect(manifest.settings?.is_mcp_enabled).toBe(true);
  });

  test('declares exactly the required bot events', () => {
    const events = asStringArray(
      manifest.settings?.event_subscriptions?.bot_events,
    ).sort();
    expect(events).toEqual(REQUIRED_BOT_EVENTS);
  });
});
