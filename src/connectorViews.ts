import type { KnownBlock, ModalView } from '@slack/types';
import {
  CONNECTOR_SECRET_MASK,
  MAX_CONNECTOR_HEADERS,
  MAX_CONNECTOR_NAME_LENGTH,
  parseConnectorUrl,
  validateHeaderName,
  validateHeaderValue,
  type ConnectorHeaderUpdate,
  type ConnectorSummary,
} from './connectors';

export const CONNECTORS_ADD_ACTION_ID = 'connectors_add';
export const CONNECTORS_EDIT_ACTION_ID = 'connectors_edit';
export const CONNECTORS_REMOVE_ACTION_ID = 'connectors_remove';

export const CONNECTORS_ADD_MODAL_CALLBACK_ID = 'connectors_add_modal';
export const CONNECTORS_EDIT_MODAL_CALLBACK_ID = 'connectors_edit_modal';
export const CONNECTORS_REMOVE_MODAL_CALLBACK_ID = 'connectors_remove_modal';

export const CONNECTOR_NAME_BLOCK_ID = 'connector_name';
export const CONNECTOR_URL_BLOCK_ID = 'connector_url';
export const CONNECTOR_HEADERS_BLOCK_ID = 'connector_headers';

export const CONNECTOR_NAME_ACTION_ID = 'connector_name_input';
export const CONNECTOR_URL_ACTION_ID = 'connector_url_input';
export const CONNECTOR_HEADERS_ACTION_ID = 'connector_headers_input';

const MAX_CARD_CONNECTORS = 20;
const MAX_SECTION_TEXT = 3000;
const MAX_MESSAGE_BLOCKS = 50;

export class ConnectorFormError extends Error {
  readonly blockId: string;

  constructor(blockId: string, message: string) {
    super(message);
    this.name = 'ConnectorFormError';
    this.blockId = blockId;
  }
}

export type SlackViewState = {
  private_metadata?: string;
  state?: {
    values?: Record<
      string,
      Record<string, { value?: string | null; type?: string } | undefined> | undefined
    >;
  };
};

export type ConnectorFormSubmission = {
  name: string;
  url: string;
  headers: ConnectorHeaderUpdate;
};

function escapeMrkdwn(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1))}…`;
}

function clampSectionText(text: string): string {
  return truncate(text, MAX_SECTION_TEXT);
}

function plainText(text: string): { type: 'plain_text'; text: string; emoji: false } {
  return { type: 'plain_text', text, emoji: false };
}

function formatHeaderNamesForInitialValue(headerNames: readonly string[]): string {
  return headerNames
    .slice(0, MAX_CONNECTOR_HEADERS)
    .map((name) => `${name}:`)
    .join('\n');
}

/**
 * `!connectors` card. Only summaries (no secret header values) are accepted,
 * and all user-controlled text is escaped before entering mrkdwn.
 */
export function buildConnectorsCard(connectors: readonly ConnectorSummary[]): {
  text: string;
  blocks: KnownBlock[];
} {
  const blocks: KnownBlock[] = [];
  blocks.push({ type: 'header', text: plainText('Connectors') });
  blocks.push({
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: 'Remote MCP connectors for your account. URLs and secret headers are encrypted at rest; secret values are never shown in Slack.',
    },
  });

  if (connectors.length === 0) {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: 'No connectors configured yet. Use *Add connector* to connect an HTTPS MCP server.',
      },
    });
  } else {
    const shown = connectors.slice(0, MAX_CARD_CONNECTORS);
    for (const connector of shown) {
      const name = escapeMrkdwn(truncate(connector.name, 160));
      const url = escapeMrkdwn(truncate(connector.url, 600));
      const headerNames = connector.headerNames.slice(0, MAX_CONNECTOR_HEADERS);
      const headerLine =
        headerNames.length === 0
          ? 'No secret headers'
          : `Headers: ${headerNames
              .map((header) => `${escapeMrkdwn(truncate(header, 64))}: ${CONNECTOR_SECRET_MASK}`)
              .join(', ')}`;
      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: clampSectionText(`*${name}*\n${url}\n${headerLine}`),
        },
      });
      blocks.push({
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: plainText('Edit'),
            action_id: CONNECTORS_EDIT_ACTION_ID,
            value: connector.id,
          },
          {
            type: 'button',
            text: plainText('Remove'),
            action_id: CONNECTORS_REMOVE_ACTION_ID,
            value: connector.id,
            style: 'danger',
          },
        ],
      });
    }
    if (connectors.length > shown.length) {
      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `_${connectors.length - shown.length} more connectors are hidden._`,
        },
      });
    }
  }

  blocks.push({
    type: 'actions',
    elements: [
      {
        type: 'button',
        text: plainText('Add connector'),
        action_id: CONNECTORS_ADD_ACTION_ID,
        style: 'primary',
      },
    ],
  });

  if (blocks.length > MAX_MESSAGE_BLOCKS) blocks.length = MAX_MESSAGE_BLOCKS;
  return { text: 'Connectors', blocks };
}

/**
 * Add-connector modal. Secret header values are never prefilled because there
 * are none yet; the headers field is optional.
 */
export function buildAddConnectorModal(): ModalView {
  const blocks: KnownBlock[] = [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: 'Connect a remote MCP server over HTTPS. Header values are encrypted at rest and are never sent back to Slack.',
      },
    },
    {
      type: 'input',
      block_id: CONNECTOR_NAME_BLOCK_ID,
      label: plainText('Name'),
      element: {
        type: 'plain_text_input',
        action_id: CONNECTOR_NAME_ACTION_ID,
        max_length: MAX_CONNECTOR_NAME_LENGTH,
        placeholder: plainText('Example MCP server'),
      },
    },
    {
      type: 'input',
      block_id: CONNECTOR_URL_BLOCK_ID,
      label: plainText('HTTPS URL'),
      element: {
        type: 'plain_text_input',
        action_id: CONNECTOR_URL_ACTION_ID,
        max_length: 2048,
        placeholder: plainText('https://mcp.example.com/mcp'),
      },
    },
    {
      type: 'input',
      block_id: CONNECTOR_HEADERS_BLOCK_ID,
      label: plainText('Secret headers (one "Name: value" per line)'),
      hint: plainText('Optional. Header values are encrypted and will only be shown masked.'),
      optional: true,
      element: {
        type: 'plain_text_input',
        action_id: CONNECTOR_HEADERS_ACTION_ID,
        multiline: true,
        max_length: MAX_SECTION_TEXT,
        placeholder: plainText('Authorization: Bearer …\nX-API-Key: …'),
      },
    },
  ];

  return {
    type: 'modal',
    callback_id: CONNECTORS_ADD_MODAL_CALLBACK_ID,
    title: plainText('Add connector'),
    submit: plainText('Add'),
    close: plainText('Cancel'),
    blocks,
  };
}

/**
 * Edit-connector modal. Existing header names are listed with empty values so
 * stored secrets are never sent to Slack; leaving a value blank keeps it.
 */
export function buildEditConnectorModal(connector: ConnectorSummary): ModalView {
  const initialHeaders = formatHeaderNamesForInitialValue(connector.headerNames);
  const headerElement: {
    type: 'plain_text_input';
    action_id: string;
    multiline: boolean;
    max_length: number;
    placeholder: { type: 'plain_text'; text: string; emoji: false };
    initial_value?: string;
  } = {
    type: 'plain_text_input',
    action_id: CONNECTOR_HEADERS_ACTION_ID,
    multiline: true,
    max_length: MAX_SECTION_TEXT,
    placeholder: plainText('Authorization: Bearer …\nX-API-Key: …'),
  };
  if (initialHeaders.length > 0) headerElement.initial_value = initialHeaders;

  const blocks: KnownBlock[] = [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: 'Update the connector. Stored secret header values are never sent back to Slack: leave a value blank to keep the existing secret, or remove its line to delete that header.',
      },
    },
    {
      type: 'input',
      block_id: CONNECTOR_NAME_BLOCK_ID,
      label: plainText('Name'),
      element: {
        type: 'plain_text_input',
        action_id: CONNECTOR_NAME_ACTION_ID,
        max_length: MAX_CONNECTOR_NAME_LENGTH,
        initial_value: connector.name,
      },
    },
    {
      type: 'input',
      block_id: CONNECTOR_URL_BLOCK_ID,
      label: plainText('HTTPS URL'),
      element: {
        type: 'plain_text_input',
        action_id: CONNECTOR_URL_ACTION_ID,
        max_length: 2048,
        initial_value: connector.url,
      },
    },
    {
      type: 'input',
      block_id: CONNECTOR_HEADERS_BLOCK_ID,
      label: plainText('Secret headers (one "Name: value" per line)'),
      hint: plainText(
        'Leave an existing header value blank to keep the stored secret. Add new lines for new headers.',
      ),
      optional: true,
      element: headerElement,
    },
  ];

  return {
    type: 'modal',
    callback_id: CONNECTORS_EDIT_MODAL_CALLBACK_ID,
    title: plainText('Edit connector'),
    submit: plainText('Save'),
    close: plainText('Cancel'),
    private_metadata: JSON.stringify({ v: 1, connectorId: connector.id }),
    blocks,
  };
}

export function buildRemoveConnectorModal(connector: ConnectorSummary): ModalView {
  const name = escapeMrkdwn(truncate(connector.name, 200));
  const url = escapeMrkdwn(truncate(connector.url, 600));
  const blocks: KnownBlock[] = [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: clampSectionText(
          `Remove *${name}*?\n${url}\n\nThis deletes its stored secret headers and all per-tool permissions for this connector.`,
        ),
      },
    },
  ];
  return {
    type: 'modal',
    callback_id: CONNECTORS_REMOVE_MODAL_CALLBACK_ID,
    title: plainText('Remove connector'),
    submit: plainText('Remove'),
    close: plainText('Cancel'),
    private_metadata: JSON.stringify({ v: 1, connectorId: connector.id }),
    blocks,
  };
}

function readPlainTextInput(
  view: SlackViewState,
  blockId: string,
  actionId: string,
  options: { optional?: boolean } = {},
): string {
  const block = view.state?.values?.[blockId];
  const action = block?.[actionId];
  if (!action || typeof action !== 'object') {
    if (options.optional === true) return '';
    throw new ConnectorFormError(blockId, 'This field is required.');
  }
  if (action.value === null || action.value === undefined) {
    if (options.optional === true) return '';
    throw new ConnectorFormError(blockId, 'This field is required.');
  }
  if (typeof action.value !== 'string') {
    throw new ConnectorFormError(blockId, 'This field is required.');
  }
  return action.value;
}

/**
 * Parse the `Name: value` header textarea. Blank values are only valid for
 * existing header names and mean "keep the stored secret".
 */
export function parseConnectorHeadersInput(
  raw: string,
  existingHeaderNames: readonly string[] = [],
): ConnectorHeaderUpdate {
  const existingByLower = new Map<string, string>();
  for (const name of existingHeaderNames) {
    const lower = name.toLowerCase();
    if (!existingByLower.has(lower)) existingByLower.set(lower, name);
  }

  const set: Record<string, string> = {};
  const keep: string[] = [];
  const seen = new Set<string>();

  const lines = raw.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const colon = line.indexOf(':');
    if (colon < 0) {
      throw new ConnectorFormError(
        CONNECTOR_HEADERS_BLOCK_ID,
        'Each header line must look like "Name: value".',
      );
    }
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (name.length === 0) {
      throw new ConnectorFormError(CONNECTOR_HEADERS_BLOCK_ID, 'Header name is required.');
    }
    try {
      validateHeaderName(name);
      if (value.length > 0) validateHeaderValue(value);
    } catch (error) {
      throw new ConnectorFormError(
        CONNECTOR_HEADERS_BLOCK_ID,
        error instanceof Error ? error.message : 'Invalid header.',
      );
    }
    const lower = name.toLowerCase();
    if (seen.has(lower)) {
      throw new ConnectorFormError(
        CONNECTOR_HEADERS_BLOCK_ID,
        `Duplicate header "${name}".`,
      );
    }
    if (value.length === 0) {
      const original = existingByLower.get(lower);
      if (!original) {
        throw new ConnectorFormError(
          CONNECTOR_HEADERS_BLOCK_ID,
          `A value is required for header "${name}".`,
        );
      }
      seen.add(lower);
      keep.push(original);
      continue;
    }
    seen.add(lower);
    set[name] = value;
  }

  if (seen.size > MAX_CONNECTOR_HEADERS) {
    throw new ConnectorFormError(CONNECTOR_HEADERS_BLOCK_ID, 'Too many headers.');
  }
  return { set, keep };
}

export function parseConnectorFormSubmission(
  view: SlackViewState,
  options: { existingHeaderNames?: readonly string[] } = {},
): ConnectorFormSubmission {
  const rawName = readPlainTextInput(view, CONNECTOR_NAME_BLOCK_ID, CONNECTOR_NAME_ACTION_ID);
  const name = rawName.trim();
  if (name.length === 0) {
    throw new ConnectorFormError(CONNECTOR_NAME_BLOCK_ID, 'Connector name is required.');
  }
  if (name.length > MAX_CONNECTOR_NAME_LENGTH) {
    throw new ConnectorFormError(CONNECTOR_NAME_BLOCK_ID, 'Connector name is too long.');
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw new ConnectorFormError(
      CONNECTOR_NAME_BLOCK_ID,
      'Connector name contains invalid characters.',
    );
  }

  const rawUrl = readPlainTextInput(view, CONNECTOR_URL_BLOCK_ID, CONNECTOR_URL_ACTION_ID);
  if (rawUrl.trim().length === 0) {
    throw new ConnectorFormError(CONNECTOR_URL_BLOCK_ID, 'Connector URL is required.');
  }
  let parsedUrl: URL;
  try {
    parsedUrl = parseConnectorUrl(rawUrl);
  } catch (error) {
    throw new ConnectorFormError(
      CONNECTOR_URL_BLOCK_ID,
      error instanceof Error ? error.message : 'Invalid connector URL.',
    );
  }

  const rawHeaders = readPlainTextInput(
    view,
    CONNECTOR_HEADERS_BLOCK_ID,
    CONNECTOR_HEADERS_ACTION_ID,
    { optional: true },
  );
  const headers = parseConnectorHeadersInput(rawHeaders, options.existingHeaderNames ?? []);

  return { name, url: parsedUrl.href, headers };
}

export function parseConnectorIdSubmission(view: SlackViewState): string {
  const metadata = view.private_metadata;
  if (typeof metadata !== 'string' || metadata.length === 0) {
    throw new ConnectorFormError('', 'Missing connector reference.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadata);
  } catch {
    throw new ConnectorFormError('', 'Invalid connector reference.');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ConnectorFormError('', 'Invalid connector reference.');
  }
  const connectorId = (parsed as Record<string, unknown>).connectorId;
  if (
    typeof connectorId !== 'string' ||
    connectorId.length === 0 ||
    connectorId.length > 128 ||
    /[\u0000-\u001f\u007f]/.test(connectorId)
  ) {
    throw new ConnectorFormError('', 'Invalid connector reference.');
  }
  return connectorId;
}

export function parseRemoveConnectorSubmission(view: SlackViewState): { connectorId: string } {
  return { connectorId: parseConnectorIdSubmission(view) };
}
