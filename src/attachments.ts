import { join } from 'node:path';

export type DetectedFileType = 'png' | 'jpeg' | 'gif' | 'webp' | 'pdf';

export type SlackAttachmentFile = {
  id: string;
  name?: string;
  title?: string;
  mimetype?: string;
  filetype?: string;
  size?: number;
  url_private?: string;
  url_private_download?: string;
  mode?: string;
};

export type SavedAttachment = {
  fileId: string;
  name: string;
  path: string;
  /** Magic-byte type, or null for ordinary files such as text, CSV or Office documents. */
  detectedType: DetectedFileType | null;
  isImage: boolean;
  inline: boolean;
  /** Present when the file was saved but cannot be passed inline to the model. */
  reason?: string;
  bytes: number;
};

export type SkippedAttachment = {
  fileId: string;
  name: string;
  reason: string;
};

export type DownloadAttachmentsResult = {
  saved: SavedAttachment[];
  /** Saved image paths that may be passed inline to the model. */
  inlineImages: string[];
  skipped: SkippedAttachment[];
};

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type AttachmentWriter = (path: string, data: Uint8Array) => Promise<void>;

export type AttachmentDownloaderDeps = {
  botToken: string;
  fetch: FetchLike;
  writeFile: AttachmentWriter;
  now: () => number;
  randomId?: () => string;
  sleep?: (ms: number) => Promise<void>;
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxRedirects?: number;
  maxRateLimitRetries?: number;
};

export type AttachmentDownloader = {
  download(
    files: readonly SlackAttachmentFile[],
    destinationDir: string,
    options?: { signal?: AbortSignal },
  ): Promise<DownloadAttachmentsResult>;
};

export const DEFAULT_MAX_ATTACHMENT_FILES = 10;
export const DEFAULT_MAX_ATTACHMENT_FILE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_ATTACHMENT_TOTAL_BYTES = 50 * 1024 * 1024;
export const DEFAULT_MAX_ATTACHMENT_REDIRECTS = 5;

const ALLOWED_SLACK_HOSTS: Record<string, true> = {
  'files.slack.com': true,
  'slack-files.com': true,
  'www.slack-files.com': true,
};
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const IMAGE_EXTENSIONS: Record<string, true> = {
  png: true,
  jpg: true,
  jpeg: true,
  gif: true,
  webp: true,
  bmp: true,
  svg: true,
  tif: true,
  tiff: true,
  heic: true,
  avif: true,
  ico: true,
};
const EXTENSIONS: Record<DetectedFileType, string> = {
  png: 'png',
  jpeg: 'jpg',
  gif: 'gif',
  webp: 'webp',
  pdf: 'pdf',
};

class AttachmentSkipError extends Error {
  override name = 'AttachmentSkipError';
}

function startsWithBytes(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[offset + i] !== signature[i]) return false;
  }
  return true;
}

function asciiBytes(text: string): number[] {
  return [...text].map((character) => character.charCodeAt(0));
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];
const GIF87A = asciiBytes('GIF87a');
const GIF89A = asciiBytes('GIF89a');
const RIFF = asciiBytes('RIFF');
const WEBP = asciiBytes('WEBP');
const PDF_SIGNATURE = asciiBytes('%PDF-');

/** Detect supported formats from the file's magic bytes only. */
export function detectFileType(bytes: Uint8Array): DetectedFileType | null {
  if (startsWithBytes(bytes, PNG_SIGNATURE)) return 'png';
  if (startsWithBytes(bytes, JPEG_SIGNATURE)) return 'jpeg';
  if (startsWithBytes(bytes, GIF87A) || startsWithBytes(bytes, GIF89A)) return 'gif';
  if (
    bytes.length >= 12 &&
    startsWithBytes(bytes, RIFF) &&
    startsWithBytes(bytes, WEBP, 8)
  ) {
    return 'webp';
  }
  if (startsWithBytes(bytes, PDF_SIGNATURE)) return 'pdf';
  return null;
}

/** True only for absolute https Slack file host URLs on the default port. */
export function isAllowedSlackFileUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return false;
    if (url.username.length > 0 || url.password.length > 0) return false;
    if (url.port.length > 0 && url.port !== '443') return false;
    return ALLOWED_SLACK_HOSTS[url.hostname.toLowerCase()] === true;
  } catch {
    return false;
  }
}

function parseSlackUrl(raw: string, base: string | undefined, label: string): URL {
  let url: URL;
  try {
    url = base === undefined ? new URL(raw) : new URL(raw, base);
  } catch {
    throw new AttachmentSkipError(`${label} is invalid`);
  }
  if (url.protocol !== 'https:') {
    throw new AttachmentSkipError(`${label} is not a Slack https host`);
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new AttachmentSkipError(`${label} is not a Slack https host`);
  }
  if (url.port.length > 0 && url.port !== '443') {
    throw new AttachmentSkipError(`${label} is not a Slack https host`);
  }
  if (ALLOWED_SLACK_HOSTS[url.hostname.toLowerCase()] !== true) {
    throw new AttachmentSkipError(`${label} is not a Slack https host`);
  }
  return url;
}

function sanitizeDisplayName(file: SlackAttachmentFile): string {
  const raw =
    typeof file.name === 'string' && file.name.trim().length > 0
      ? file.name
      : typeof file.title === 'string' && file.title.trim().length > 0
        ? file.title
        : file.id;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return cleaned.length > 0 ? cleaned.slice(0, 100) : 'attachment';
}

function sanitizeStem(original: string): string {
  const base = original.replace(/\\/g, '/').split('/').pop() ?? '';
  const withoutExtension = base.includes('.') ? base.slice(0, base.lastIndexOf('.')) : base;
  const cleaned = withoutExtension
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 40);
  return cleaned.length > 0 ? cleaned : 'file';
}

function declaredAsImage(file: SlackAttachmentFile): boolean {
  const mimetype = typeof file.mimetype === 'string' ? file.mimetype.toLowerCase() : '';
  if (mimetype.startsWith('image/')) return true;
  const name = typeof file.name === 'string' ? file.name : '';
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false;
  return IMAGE_EXTENSIONS[name.slice(dot + 1).toLowerCase()] === true;
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Body may already be consumed or locked.
  }
}

type BodyReadResult = { kind: 'ok'; bytes: Uint8Array } | { kind: 'too-large' };

async function readBodyLimited(response: Response, limit: number): Promise<BodyReadResult> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && contentLength.trim().length > 0) {
    const parsed = Number(contentLength);
    if (Number.isFinite(parsed) && parsed > limit) {
      await discardBody(response);
      return { kind: 'too-large' };
    }
  }

  const body = response.body;
  if (body === null) {
    let buffer: ArrayBuffer;
    try {
      buffer = await response.arrayBuffer();
    } catch {
      throw new AttachmentSkipError('download failed');
    }
    if (buffer.byteLength > limit) return { kind: 'too-large' };
    return { kind: 'ok', bytes: new Uint8Array(buffer) };
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const result = await reader.read().catch(() => {
        throw new AttachmentSkipError('download failed');
      });
      if (result.done) break;
      const chunk = result.value;
      if (!chunk || chunk.byteLength === 0) continue;
      if (total + chunk.byteLength > limit) {
        try {
          await reader.cancel();
        } catch {
          // Cancellation is best effort.
        }
        return { kind: 'too-large' };
      }
      chunks.push(chunk);
      total += chunk.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already cancelled or released.
    }
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { kind: 'ok', bytes };
}

export function createAttachmentDownloader(deps: AttachmentDownloaderDeps): AttachmentDownloader {
  if (typeof deps.botToken !== 'string' || deps.botToken.length === 0) {
    throw new Error('Attachment downloader requires a bot token');
  }
  const maxFiles = Math.max(0, Math.floor(deps.maxFiles ?? DEFAULT_MAX_ATTACHMENT_FILES));
  const maxFileBytes = Math.max(
    0,
    Math.floor(deps.maxFileBytes ?? DEFAULT_MAX_ATTACHMENT_FILE_BYTES),
  );
  const maxTotalBytes = Math.max(
    0,
    Math.floor(deps.maxTotalBytes ?? DEFAULT_MAX_ATTACHMENT_TOTAL_BYTES),
  );
  const maxRedirects = Math.max(0, Math.floor(deps.maxRedirects ?? DEFAULT_MAX_ATTACHMENT_REDIRECTS));
  const maxRateLimitRetries = Math.max(
    0,
    Math.floor(deps.maxRateLimitRetries ?? 3),
  );
  const sleep =
    deps.sleep ??
    ((ms: number) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, ms);
      return promise;
    });
  const randomId =
    deps.randomId ?? (() => Math.random().toString(36).slice(2, 14));
  const now = deps.now;

  async function fetchWithRedirects(
    initialUrl: URL,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    let url = initialUrl;
    let redirects = 0;
    let rateLimitRetries = 0;
    while (true) {
      let response: Response;
      try {
        response = await deps.fetch(url.toString(), {
          method: 'GET',
          redirect: 'manual',
          headers: {
            Authorization: `Bearer ${deps.botToken}`,
            Accept: '*/*',
          },
          ...(signal === undefined ? {} : { signal }),
        });
      } catch {
        throw new AttachmentSkipError('download failed');
      }

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get('location');
        await discardBody(response);
        if (location === null || location.trim().length === 0) {
          throw new AttachmentSkipError('redirect had no destination');
        }
        if (redirects >= maxRedirects) {
          throw new AttachmentSkipError('too many redirects');
        }
        redirects += 1;
        url = parseSlackUrl(location, url.toString(), 'redirect URL');
        continue;
      }

      if (response.status === 429) {
        await discardBody(response);
        if (rateLimitRetries >= maxRateLimitRetries) {
          throw new AttachmentSkipError('Slack rate limited the download');
        }
        rateLimitRetries += 1;
        const header = response.headers.get('retry-after');
        let delayMs = 1000;
        if (header !== null) {
          const parsed = Number(header);
          if (Number.isFinite(parsed) && parsed >= 0) delayMs = parsed * 1000;
        }
        if (delayMs > 60_000) {
          throw new AttachmentSkipError('Slack rate limited the download');
        }
        await sleep(delayMs);
        continue;
      }

      if (!response.ok) {
        const status = response.status;
        await discardBody(response);
        throw new AttachmentSkipError(`Slack returned HTTP ${status}`);
      }
      return response;
    }
  }

  function ordinaryExtension(originalName: string): string {
    const base = originalName.replace(/\\/g, '/').split('/').pop() ?? '';
    const dot = base.lastIndexOf('.');
    if (dot <= 0) return 'bin';
    const candidate = base.slice(dot + 1).toLowerCase();
    return /^[a-z0-9]{1,10}$/.test(candidate) ? candidate : 'bin';
  }

  function makeUniqueFilename(
    index: number,
    detected: DetectedFileType | null,
    originalName: string,
    used: Set<string>,
  ): string {
    const stem = sanitizeStem(originalName);
    const token =
      String(randomId())
        .replace(/[^A-Za-z0-9_-]/g, '')
        .slice(0, 16) || 'x';
    const timestamp = Math.max(0, Math.trunc(now()));
    const extension = detected === null ? ordinaryExtension(originalName) : EXTENSIONS[detected];
    const base = `attachment-${timestamp}-${index}-${token}-${stem}`;
    let candidate = `${base}.${extension}`;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}-${suffix}.${extension}`;
      suffix += 1;
    }
    used.add(candidate);
    return candidate;
  }

  async function download(
    rawFiles: readonly SlackAttachmentFile[],
    destinationDir: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<DownloadAttachmentsResult> {
    if (
      typeof destinationDir !== 'string' ||
      destinationDir.length === 0 ||
      destinationDir.includes('\0')
    ) {
      throw new Error('A valid attachment destination directory is required');
    }

    const result: DownloadAttachmentsResult = {
      saved: [],
      inlineImages: [],
      skipped: [],
    };
    const usedNames = new Set<string>();
    let totalBytes = 0;
    const files = Array.isArray(rawFiles) ? rawFiles : [];

    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      if (!file) continue;
      const fileId = typeof file.id === 'string' ? file.id : `file-${index + 1}`;
      const displayName = sanitizeDisplayName(file);
      const skip = (reason: string): void => {
        result.skipped.push({ fileId, name: displayName, reason });
      };

      if (options.signal?.aborted) {
        skip('download cancelled');
        continue;
      }
      if (index >= maxFiles) {
        skip(`attachment limit of ${maxFiles} exceeded`);
        continue;
      }
      if (file.mode === 'tombstone') {
        skip('file is no longer available');
        continue;
      }

      const rawUrl =
        typeof file.url_private_download === 'string' && file.url_private_download.length > 0
          ? file.url_private_download
          : typeof file.url_private === 'string'
            ? file.url_private
            : undefined;
      if (rawUrl === undefined) {
        skip('file has no download URL');
        continue;
      }

      const remainingTotal = maxTotalBytes - totalBytes;
      if (remainingTotal <= 0) {
        skip(`total attachment size would exceed the ${maxTotalBytes}-byte limit`);
        continue;
      }
      if (typeof file.size === 'number' && Number.isFinite(file.size)) {
        if (file.size > maxFileBytes) {
          skip(`file is larger than the ${maxFileBytes}-byte limit`);
          continue;
        }
        if (file.size > remainingTotal) {
          skip(`total attachment size would exceed the ${maxTotalBytes}-byte limit`);
          continue;
        }
      }

      let initialUrl: URL;
      try {
        initialUrl = parseSlackUrl(rawUrl, undefined, 'download URL');
      } catch (error) {
        skip(error instanceof AttachmentSkipError ? error.message : 'download URL is invalid');
        continue;
      }

      let response: Response;
      try {
        response = await fetchWithRedirects(initialUrl, options.signal);
      } catch (error) {
        skip(error instanceof AttachmentSkipError ? error.message : 'download failed');
        continue;
      }

      const limit = Math.min(maxFileBytes, remainingTotal);
      const limitReason =
        maxFileBytes <= remainingTotal
          ? `file is larger than the ${maxFileBytes}-byte limit`
          : `total attachment size would exceed the ${maxTotalBytes}-byte limit`;

      let body: BodyReadResult;
      try {
        body = await readBodyLimited(response, limit);
      } catch (error) {
        skip(error instanceof AttachmentSkipError ? error.message : 'download failed');
        continue;
      }
      if (body.kind === 'too-large') {
        skip(limitReason);
        continue;
      }
      const bytes = body.bytes;

      const detected = detectFileType(bytes);
      const declaredImage = declaredAsImage(file);
      const isImage = detected !== null && detected !== 'pdf';
      const inline = isImage;
      let reason: string | undefined;
      if (inline) {
        reason = undefined;
      } else if (declaredImage) {
        reason =
          detected === 'pdf'
            ? 'mislabelled image: labelled as an image but the content is a PDF'
            : 'labelled as an image but the content is not a valid PNG, JPEG, GIF or WebP image';
      } else if (detected === 'pdf') {
        reason = 'PDF file saved but not sent inline';
      } else {
        reason = 'ordinary file saved but not sent inline';
      }

      const filename = makeUniqueFilename(index, detected, displayName, usedNames);
      const savedPath = join(destinationDir, filename);
      try {
        await deps.writeFile(savedPath, bytes);
      } catch {
        skip('could not save the file');
        continue;
      }
      totalBytes += bytes.byteLength;

      const saved: SavedAttachment = {
        fileId,
        name: displayName,
        path: savedPath,
        detectedType: detected,
        isImage,
        inline,
        ...(reason === undefined ? {} : { reason }),
        bytes: bytes.byteLength,
      };
      result.saved.push(saved);
      if (saved.inline) result.inlineImages.push(savedPath);
    }

    return result;
  }

  return { download };
}
