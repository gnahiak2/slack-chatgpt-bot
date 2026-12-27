/**
 * Markdown -> Slack mrkdwn formatting, fence-safe chunking, mention
 * neutralising and secret redaction (stateless and streaming).
 */

import { SECRET_VALUE_PATTERNS } from '../approvals';

export const REDACTED = '[REDACTED]';

export type FormatOptions = {
  /** Exact secret values that must be redacted in addition to built-in patterns. */
  secrets?: readonly string[];
};

export type SecretRedactor = {
  /** Feed a stream delta; returns text that is safe to show right now. */
  push(delta: string): string;
  /** Flush held-back text at the end of the stream. */
  flush(): string;
  /** Redact an entire string in one go. */
  redact(text: string): string;
};

type RedactionMatch = {
  index: number;
  length: number;
  replacement: string;
};

type Replacement = string | ((match: string) => string);

type PatternEntry = {
  regex: RegExp;
  replacement: Replacement;
};

const PEM_HEADER_PATTERN =
  SECRET_VALUE_PATTERNS.find(
    (pattern) =>
      pattern.source.includes('PRIVATE KEY') && !pattern.source.includes('[\\s\\S]'),
  ) ?? /-----BEGIN [A-Z ]{0,64}PRIVATE KEY-----/;
const PEM_END_PATTERN = new RegExp(
  PEM_HEADER_PATTERN.source.replace('BEGIN', 'END'),
  'g',
);
const OPEN_PEM_PATTERN = new RegExp(
  `${PEM_HEADER_PATTERN.source}[\\s\\S]*$`,
);

function replacementForPattern(pattern: RegExp): Replacement {
  const source = pattern.source;
  if (source.includes('PRIVATE KEY')) return REDACTED;
  if (source.startsWith(':') && source.includes('@')) return '://[REDACTED]@';
  if (source.includes('access_token')) {
    return (match) => {
      const equals = match.indexOf('=');
      return equals === -1 ? REDACTED : `${match.slice(0, equals + 1)}${REDACTED}`;
    };
  }
  if (pattern.flags.includes('i') && source.includes('bearer')) {
    return `Bearer ${REDACTED}`;
  }
  return REDACTED;
}

const SECRET_PATTERNS: readonly PatternEntry[] = SECRET_VALUE_PATTERNS
  .filter((pattern) => pattern !== PEM_HEADER_PATTERN)
  .map((pattern) => ({
    regex: new RegExp(
      pattern.source,
      pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`,
    ),
    replacement: replacementForPattern(pattern),
  }));

const SLACK_PREFIX = /^(?:x(?:o(?:x(?:[a-zA-Z][-.]?)?)?)?)?$/;
const SK_PREFIX = /^(?:s(?:k-?)?)?$/;
const JWT_PREFIX =
  /^e(?:y(?:J[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*)?)?)?)?$/;
const BEARER_PREFIX = /^b(?:e(?:a(?:r(?:e(?:r(?:[ \t]+[A-Za-z0-9._~+/=-]*)?)?)?)?)?)?$/i;
const AWS_PREFIX = /^A(?:K(?:I(?:A(?:[0-9A-Z]{0,16})?)?)?)?$/;
const QUERY_SECRET_KEYS = [
  'access_token',
  'api_key',
  'key',
  'secret',
  'password',
  'signature',
  'sig',
];
const PEM_BEGIN_LITERAL = '-----BEGIN ';
const PEM_END_BEGIN_LITERAL = '-----END ';
const PEM_END_LITERAL = 'PRIVATE KEY-----';
const PEM_LABEL_LIMIT = 64;

function isGithubPrefix(text: string): boolean {
  if (!text.startsWith('g')) return false;
  if (text === 'g') return true;
  const rest = text.slice(1);
  if (rest.startsWith('h')) {
    const afterH = rest.slice(1);
    if (afterH.length === 0) return true;
    if (!'pousr'.includes(afterH[0]!)) return false;
    const afterType = afterH.slice(1);
    if (afterType.length === 0) return true;
    if (!afterType.startsWith('_')) return false;
    return /^[A-Za-z0-9]*$/.test(afterType.slice(1));
  }
  if (rest.startsWith('i')) {
    if (text.startsWith('github_pat_')) {
      return /^[A-Za-z0-9_]*$/.test(text.slice('github_pat_'.length));
    }
    return 'github_pat_'.startsWith(text);
  }
  return false;
}

function isPemMarkerPrefix(text: string, beginLiteral: string): boolean {
  if (text.length <= beginLiteral.length) {
    return beginLiteral.startsWith(text);
  }
  if (!text.startsWith(beginLiteral)) return false;
  const after = text.slice(beginLiteral.length);
  if (after.length > PEM_LABEL_LIMIT + PEM_END_LITERAL.length) return false;
  for (let tailLength = 0; tailLength <= Math.min(after.length, PEM_END_LITERAL.length); tailLength += 1) {
    const tail = after.slice(after.length - tailLength);
    if (!PEM_END_LITERAL.startsWith(tail)) continue;
    const middle = after.slice(0, after.length - tailLength);
    if (/^[A-Z ]*$/.test(middle)) return true;
  }
  return false;
}

function holdPemEndSuffix(text: string): string {
  const markerMax = PEM_END_BEGIN_LITERAL.length + PEM_LABEL_LIMIT + PEM_END_LITERAL.length;
  for (let i = Math.max(0, text.length - markerMax); i < text.length; i += 1) {
    if (text[i] === '-' && isPemMarkerPrefix(text.slice(i), PEM_END_BEGIN_LITERAL)) {
      return text.slice(i);
    }
  }
  return '';
}

function isUrlUserinfoPrefix(text: string): boolean {
  if (text === ':' || text === ':/') return true;
  if (!text.startsWith('://')) return false;
  const rest = text.slice(3);
  if (/[/\s]/.test(rest)) return false;
  return !rest.includes('@');
}

function isQuerySecretPrefix(text: string): boolean {
  const first = text[0];
  if (first !== '?' && first !== '&') return false;
  const rest = text.slice(1);
  const equals = rest.indexOf('=');
  if (equals === -1) {
    const lower = rest.toLowerCase();
    return /^[a-z_]*$/.test(lower) && QUERY_SECRET_KEYS.some((key) => key.startsWith(lower));
  }
  const key = rest.slice(0, equals).toLowerCase();
  if (!QUERY_SECRET_KEYS.includes(key)) return false;
  return !/[&\s#]/.test(rest.slice(equals + 1));
}

function isPotentialStartAt(text: string, index: number): boolean {
  const suffix = text.slice(index);
  const first = suffix[0];
  const previous = index > 0 ? text[index - 1]! : '';
  switch (first) {
    case 'x':
      return !/[A-Za-z0-9_-]/.test(previous) && SLACK_PREFIX.test(suffix);
    case 's':
      return !/[A-Za-z0-9_-]/.test(previous) && SK_PREFIX.test(suffix);
    case 'e':
      return !/[A-Za-z0-9_-]/.test(previous) && JWT_PREFIX.test(suffix);
    case 'b':
    case 'B':
      return BEARER_PREFIX.test(suffix);
    case 'g':
      return !/[A-Za-z0-9_]/.test(previous) && isGithubPrefix(suffix);
    case 'A':
      return !/[A-Za-z0-9_]/.test(previous) && AWS_PREFIX.test(suffix);
    case '-':
      return isPemMarkerPrefix(suffix, PEM_BEGIN_LITERAL);
    case ':':
      return isUrlUserinfoPrefix(suffix);
    case '?':
    case '&':
      return isQuerySecretPrefix(suffix);
    default:
      return false;
  }
}

type SecretMatcher = {
  secrets: readonly string[];
  findNext(text: string, from: number): RedactionMatch | null;
  longestPotentialSuffix(text: string): string;
};

function createSecretMatcher(secrets: readonly string[]): SecretMatcher {
  const exact = [
    ...new Set(secrets.filter((value) => value.length > 0)),
  ].sort((a, b) => b.length - a.length);
  const patterns = SECRET_PATTERNS.map((entry) => ({
    regex: entry.regex,
    replacement: entry.replacement,
  }));

  return {
    secrets: exact,
    findNext(text, from) {
      let best: RedactionMatch | null = null;
      const consider = (candidate: RedactionMatch) => {
        if (
          !best ||
          candidate.index < best.index ||
          (candidate.index === best.index && candidate.length > best.length)
        ) {
          best = candidate;
        }
      };
      for (const pattern of patterns) {
        pattern.regex.lastIndex = from;
        const match = pattern.regex.exec(text);
        pattern.regex.lastIndex = 0;
        if (match) {
          const replacement =
            typeof pattern.replacement === 'function'
              ? pattern.replacement(match[0])
              : pattern.replacement;
          consider({
            index: match.index,
            length: match[0].length,
            replacement,
          });
        }
      }
      for (const secret of exact) {
        const index = text.indexOf(secret, from);
        if (index !== -1) {
          consider({ index, length: secret.length, replacement: REDACTED });
        }
      }
      return best;
    },
    longestPotentialSuffix(text) {
      let bestStart = text.length;
      for (let i = 0; i < text.length; i += 1) {
        const ch = text[i]!;
        if (
          ch === 'x' ||
          ch === 's' ||
          ch === 'e' ||
          ch === 'b' ||
          ch === 'B' ||
          ch === 'g' ||
          ch === 'A' ||
          ch === '-' ||
          ch === ':' ||
          ch === '?' ||
          ch === '&'
        ) {
          if (isPotentialStartAt(text, i)) {
            bestStart = i;
            break;
          }
        }
      }
      for (const secret of exact) {
        const max = Math.min(secret.length, text.length);
        for (let length = max; length > 0; length--) {
          if (text.endsWith(secret.slice(0, length))) {
            const start = text.length - length;
            if (start < bestStart) {
              bestStart = start;
            }
            break;
          }
        }
      }
      return text.slice(bestStart);
    },
  };
}

function redactWithMatcher(text: string, matcher: SecretMatcher): string {
  let out = '';
  let cursor = 0;
  while (cursor < text.length) {
    const match = matcher.findNext(text, cursor);
    if (!match) {
      out += text.slice(cursor);
      break;
    }
    out += text.slice(cursor, match.index);
    out += match.replacement;
    cursor = match.index + match.length;
  }
  if (OPEN_PEM_PATTERN.test(out)) {
    out = out.replace(OPEN_PEM_PATTERN, REDACTED);
  }
  return out;
}

/**
 * Redact secrets from a complete string. Slower than the streaming redactor
 * only in that it keeps rescanning the suffix; used for final/trusted text.
 */
export function redactSecrets(
  text: string,
  secrets: readonly string[] = [],
): string {
  return redactWithMatcher(text, createSecretMatcher(secrets));
}

/**
 * Stateful redactor for streamed model output. It holds back a trailing
 * fragment that could grow into a secret, so secrets split across deltas are
 * redacted without leaking their prefix.
 */
export function createSecretRedactor(options: FormatOptions = {}): SecretRedactor {
  const matcher = createSecretMatcher(options.secrets ?? []);
  let pending = '';
  let pemOpen = false;

  const drain = (final: boolean): string => {
    let rest = pending;
    let out = '';
    while (rest.length > 0) {
      if (pemOpen) {
        PEM_END_PATTERN.lastIndex = 0;
        const endMatch = PEM_END_PATTERN.exec(rest);
        if (endMatch) {
          pemOpen = false;
          rest = rest.slice(endMatch.index + endMatch[0].length);
          continue;
        }
        if (final) {
          rest = '';
          break;
        }
        rest = holdPemEndSuffix(rest);
        break;
      }

      const match = matcher.findNext(rest, 0);
      PEM_HEADER_PATTERN.lastIndex = 0;
      const headerMatch = PEM_HEADER_PATTERN.exec(rest);
      const pemIndex = headerMatch ? headerMatch.index : -1;
      if (pemIndex !== -1 && (match === null || pemIndex < match.index)) {
        out += rest.slice(0, pemIndex);
        out += REDACTED;
        const afterHeader = rest.slice(pemIndex + (headerMatch?.[0]?.length ?? 0));
        PEM_END_PATTERN.lastIndex = 0;
        const endMatch = PEM_END_PATTERN.exec(afterHeader);
        if (endMatch) {
          rest = afterHeader.slice(endMatch.index + endMatch[0].length);
        } else {
          pemOpen = true;
          rest = final ? '' : holdPemEndSuffix(afterHeader);
        }
        continue;
      }

      if (!match) {
        if (final) {
          out += rest;
          rest = '';
          break;
        }
        const hold = matcher.longestPotentialSuffix(rest);
        out += rest.slice(0, rest.length - hold.length);
        rest = hold;
        break;
      }

      if (!final) {
        const hold = matcher.longestPotentialSuffix(rest);
        const holdStart = rest.length - hold.length;
        // A possible longer secret overlaps the matched token: wait for more
        // input rather than emitting either part early.
        if (hold.length > 0 && holdStart <= match.index) {
          out += rest.slice(0, holdStart);
          rest = rest.slice(holdStart);
          break;
        }
      }

      out += rest.slice(0, match.index);
      const end = match.index + match.length;
      if (!final && end === rest.length) {
        rest = rest.slice(match.index);
        break;
      }
      out += match.replacement;
      rest = rest.slice(end);
    }
    if (final) {
      pemOpen = false;
      pending = '';
    } else {
      pending = rest;
    }
    return out;
  };

  return {
    push(delta) {
      if (delta.length === 0) return '';
      pending += delta;
      return drain(false);
    },
    flush() {
      return drain(true);
    },
    redact(text) {
      return redactWithMatcher(text, matcher);
    },
  };
}

const MENTION_PATTERN =
  /<!((?:channel|here|everyone)(?:\|[^>]*)?|subteam\^[^>]*)>/g;

/**
 * Disables broadcast and user-group mentions by replacing them with their
 * escaped text so Slack renders them literally instead of pinging users.
 */
export function neutralizeMentions(text: string): string {
  return text.replace(
    MENTION_PATTERN,
    (_match, body: string) => `&lt;!${body}&gt;`,
  );
}

/** Escape Slack mrkdwn control characters; this also neutralises mentions. */
export function escapeMrkdwn(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function tokenizeCode(text: string, tokens: string[]): string {
  const stash = (value: string): string => {
    const index = tokens.push(value) - 1;
    return `\u0000${index}\u0000`;
  };

  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '`') {
      out += text[i];
      i++;
      continue;
    }
    let run = 0;
    while (text[i + run] === '`') run++;
    let close = -1;
    let j = i + run;
    while (j < text.length) {
      if (text[j] === '`') {
        let count = 0;
        while (text[j + count] === '`') count++;
        if (count === run) {
          close = j;
          break;
        }
        j += count;
      } else {
        j++;
      }
    }
    if (close === -1) {
      out += '`'.repeat(run);
      i += run;
      continue;
    }
    let code = text.slice(i + run, close);
    if (
      code.length >= 2 &&
      code.startsWith(' ') &&
      code.endsWith(' ') &&
      code.trim().length > 0
    ) {
      code = code.slice(1, -1);
    }
    out += stash(`\`${code}\``);
    i = close + run;
  }
  return out;
}

function restoreTokens(text: string, tokens: readonly string[]): string {
  return text.replace(/\u0000(\d+)\u0000/g, (match, index: string) => {
    const value = tokens[Number(index)];
    return value === undefined ? match : value;
  });
}

function applyEmphasis(text: string): string {
  // Stash converted spans so bold markers are not reinterpreted as italics.
  // SOH markers are distinct from the NUL placeholders used by convertInline.
  const tokens: string[] = [];
  const stash = (value: string): string => {
    const index = tokens.push(value) - 1;
    return `\u0001${index}\u0001`;
  };
  const work = text
    .replace(/\*\*\*(?!\s)([^*\n]+?)(?<!\s)\*\*\*/g, (_match, inner: string) =>
      stash(`*_${inner}_*`),
    )
    .replace(/\*\*(?!\s)([^*\n]+?)(?<!\s)\*\*/g, (_match, inner: string) =>
      stash(`*${inner}*`),
    )
    .replace(/__(?!\s)([^_\n]+?)(?<!\s)__/g, (_match, inner: string) =>
      stash(`*${inner}*`),
    )
    .replace(/~~(?!\s)([^~\n]+?)(?<!\s)~~/g, (_match, inner: string) =>
      stash(`~${inner}~`),
    )
    .replace(
      /(?<!\*)\*(?![\s*])([^*\n]+?)(?<![\s*])\*(?!\*)/g,
      (_match, inner: string) => stash(`_${inner}_`),
    );
  return work.replace(/\u0001(\d+)\u0001/g, (match, index: string) => {
    const value = tokens[Number(index)];
    return value === undefined ? match : value;
  });
}

function sanitizeUrl(url: string): string {
  return url
    .trim()
    .replace(/&/g, '&amp;')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E')
    .replace(/\|/g, '%7C')
    .replace(/\s/g, '%20');
}

function convertInline(original: string): string {
  const tokens: string[] = [];
  const stash = (value: string): string => {
    const index = tokens.push(value) - 1;
    return `\u0000${index}\u0000`;
  };

  const clean = original.replace(/[\u0000\u0001]/g, '');
  let work = tokenizeCode(clean, tokens);

  // Markdown links and images.
  work = work.replace(
    /!?\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g,
    (_match, labelRaw: string, urlRaw: string) => {
      const rawLabel = restoreTokens(labelRaw, tokens).replace(/\u0000/g, '');
      const label = applyEmphasis(escapeMrkdwn(rawLabel)).replace(/\|/g, '¦');
      const safeUrl = sanitizeUrl(urlRaw);
      if (/^(?:https?:\/\/|mailto:)/i.test(safeUrl)) {
        const text = label.length > 0 ? label : escapeMrkdwn(safeUrl);
        return stash(`<${safeUrl}|${text}>`);
      }
      return stash(label);
    },
  );

  // Markdown autolinks.
  work = work.replace(
    /<((?:https?:\/\/|mailto:)[^\s<>|]+)>/gi,
    (_match, url: string) => stash(`<${sanitizeUrl(url)}>`),
  );

  work = escapeMrkdwn(work);
  work = applyEmphasis(work);
  return restoreTokens(work, tokens);
}

const FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const HEADING = /^[ \t]{0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/;
const HR = /^[ \t]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const UNORDERED = /^([ \t]*)([-*+])[ \t]+(.*)$/;
const ORDERED = /^([ \t]*)(\d+[.)])[ \t]+(.*)$/;
const TASK = /^\[([ xX])\][ \t]+(.*)$/;
const SEPARATOR = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*$/;

function isTableRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length > 0 && trimmed.includes('|');
}

function tableStart(lines: readonly string[], index: number): boolean {
  const row = lines[index];
  const separator = lines[index + 1];
  return (
    row !== undefined &&
    separator !== undefined &&
    isTableRow(row) &&
    isTableRow(separator) &&
    SEPARATOR.test(separator)
  );
}

/**
 * Convert Markdown to Slack mrkdwn. Fenced code is preserved verbatim (an
 * unclosed fence is closed so streaming output renders cleanly), tables become
 * fenced code blocks, headings become bold lines, Markdown links become Slack
 * links, list bullets become "•" and mentions/secrets are neutralised.
 */
export function markdownToMrkdwn(
  markdown: string,
  options: FormatOptions = {},
): string {
  const secrets = options.secrets ?? [];
  const source = redactSecrets(markdown.replace(/\r\n?/g, '\n'), secrets);
  const lines = source.split('\n');
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';

    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      out.push('```');
      i++;
      while (i < lines.length) {
        const inner = lines[i] ?? '';
        const close = FENCE_CLOSE.exec(inner);
        if (close) {
          i++;
          break;
        }
        out.push(inner);
        i++;
      }
      out.push('```');
      continue;
    }

    if (tableStart(lines, i)) {
      const rows: string[] = [];
      while (i < lines.length && isTableRow(lines[i] ?? '')) {
        rows.push((lines[i] ?? '').replace(/```/g, 'ˋˋˋ'));
        i++;
      }
      out.push('```');
      out.push(...rows);
      out.push('```');
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const text = convertInline(heading[2] ?? '');
      out.push(text.length > 0 ? `*${text}*` : '');
      i++;
      continue;
    }

    if (HR.test(line)) {
      out.push('────────────────');
      i++;
      continue;
    }

    if (/^[ \t]{0,3}>[ \t]?/.test(line)) {
      const rest = line.replace(/^[ \t]{0,3}>[ \t]?/, '');
      out.push(`> ${convertInline(rest)}`);
      i++;
      continue;
    }

    const unordered = UNORDERED.exec(line);
    if (unordered) {
      const indent = (unordered[1] ?? '').replace(/\t/g, '  ');
      let content = unordered[3] ?? '';
      let bullet = '•';
      const task = TASK.exec(content);
      if (task) {
        bullet = task[1] === ' ' ? '☐' : '☑';
        content = task[2] ?? '';
      }
      out.push(`${indent}${bullet} ${convertInline(content)}`);
      i++;
      continue;
    }

    const ordered = ORDERED.exec(line);
    if (ordered) {
      const indent = (ordered[1] ?? '').replace(/\t/g, '  ');
      const marker = ordered[2] ?? '1.';
      const content = ordered[3] ?? '';
      out.push(`${indent}${marker} ${convertInline(content)}`);
      i++;
      continue;
    }

    out.push(convertInline(line));
    i++;
  }

  return redactSecrets(out.join('\n'), secrets);
}

function fenceMarkerOf(line: string): string | null {
  const match = /^[ \t]*(`{3,}|~{3,})/.exec(line);
  return match ? (match[1] ?? null) : null;
}

function isClosingFence(line: string, marker: string): boolean {
  const match = FENCE_CLOSE.exec(line);
  if (!match) return false;
  const candidate = match[1] ?? '';
  return candidate[0] === marker[0] && candidate.length >= marker.length;
}

/**
 * Split mrkdwn into chunks of at most `maxLength` characters. A chunk never
 * ends inside an open code fence: the fence is closed at the end of the chunk
 * and reopened at the start of the next one.
 */
export function chunkMrkdwn(text: string, maxLength = 3000): string[] {
  if (text.length === 0) return [];
  const limit = Math.max(16, Math.floor(maxLength));
  if (text.length <= limit) return [text];

  const lines = text.split('\n');
  const chunks: string[] = [];
  let current = '';
  let fence: string | null = null;

  const separator = (): string => (current.length === 0 ? '' : '\n');
  const closeReserve = (): number =>
    fence === null ? 0 : 1 + fence.length;
  const fits = (line: string): boolean =>
    current.length + separator().length + line.length + closeReserve() <= limit;
  const pushChunk = (): void => {
    let chunk = current;
    if (fence !== null) {
      chunk += `\n${fence}`;
    }
    if (chunk.length > 0) {
      chunks.push(chunk);
    }
    current = '';
  };
  const reopen = (): void => {
    if (fence !== null) {
      current = fence;
    } else {
      current = '';
    }
  };
  const append = (line: string): void => {
    current += separator() + line;
  };

  for (const line of lines) {
    const trimmedMarker = fenceMarkerOf(line);
    const closes = fence !== null && isClosingFence(line, fence);

    if (fence !== null && closes) {
      if (fits(line)) {
        append(line);
        fence = null;
      } else {
        // The auto-close of the previous chunk already closes the fence.
        pushChunk();
        fence = null;
      }
      continue;
    }

    if (fits(line)) {
      append(line);
      if (fence === null && trimmedMarker !== null) {
        fence = trimmedMarker;
      }
      continue;
    }

    // Line does not fit in the current chunk.
    if (current.length > 0) {
      pushChunk();
      reopen();
    }

    if (fits(line)) {
      append(line);
      if (fence === null && trimmedMarker !== null) {
        fence = trimmedMarker;
      }
      continue;
    }

    // Single line longer than the chunk budget: split it, hard-splitting inside
    // fences and preferring word boundaries in prose.
    let remaining = line;
    while (remaining.length > 0) {
      const closing = closeReserve();
      const available =
        limit - current.length - separator().length - closing;
      if (available <= 0) {
        pushChunk();
        reopen();
        continue;
      }
      if (remaining.length <= available) {
        append(remaining);
        remaining = '';
        break;
      }
      let cut = available;
      if (fence === null) {
        const space = remaining.lastIndexOf(' ', available);
        if (space >= Math.floor(available / 2)) {
          cut = space + 1;
        }
      }
      const piece = remaining.slice(0, cut);
      remaining = remaining.slice(cut);
      append(piece);
      pushChunk();
      reopen();
    }

    if (fence === null && trimmedMarker !== null) {
      fence = trimmedMarker;
    }
  }

  if (current.length > 0 || chunks.length === 0) {
    pushChunk();
  }
  return chunks;
}
