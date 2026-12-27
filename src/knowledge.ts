import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open as openFile, rm, unlink } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { JsonStore } from './store';

export type KnowledgeLimits = {
  maxFileBytes: number;
  maxFilesPerChannel: number;
  maxTotalBytesPerChannel: number;
  maxFileNameLength: number;
};

export const DEFAULT_KNOWLEDGE_LIMITS: KnowledgeLimits = {
  maxFileBytes: 256 * 1024,
  maxFilesPerChannel: 20,
  maxTotalBytesPerChannel: 1024 * 1024,
  maxFileNameLength: 100,
};

export const knowledgeFileRecordSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{32}$/),
  name: z.string().min(1).max(255),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  uploadedBy: z.string().regex(/^[A-Za-z0-9]{1,64}$/),
  uploadedAt: z.number().int().nonnegative(),
});

export const knowledgeChannelRecordSchema = z.object({
  files: z.array(knowledgeFileRecordSchema),
});

export type KnowledgeChannelRecord = z.infer<typeof knowledgeChannelRecordSchema>;
export type KnowledgeFileInfo = z.infer<typeof knowledgeFileRecordSchema>;

export type KnowledgeErrorCode =
  | 'invalid'
  | 'access_denied'
  | 'limit'
  | 'conflict'
  | 'not_found'
  | 'io';

export class KnowledgeError extends Error {
  readonly code: KnowledgeErrorCode;

  constructor(code: KnowledgeErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'KnowledgeError';
    this.code = code;
  }
}

export type MemberCheckInput = { userId: string; channelId: string };
export type AdminCheckInput = MemberCheckInput;

export type KnowledgeBaseOptions = {
  store: JsonStore<KnowledgeChannelRecord>;
  /** Private directory holding stored channel files. */
  filesDir: string;
  /** Private directory under which per-run read-only snapshots are created. */
  snapshotRoot: string;
  now: () => number;
  /** Must resolve to true only for a verified, non-guest member of the channel. */
  verifyMember: (input: MemberCheckInput) => Promise<boolean>;
  /** Must resolve to true only for a channel/workspace admin. */
  isAdmin: (input: AdminCheckInput) => Promise<boolean>;
  limits?: Partial<KnowledgeLimits>;
};

export type KnowledgeSnapshotFile = Readonly<{
  name: string;
  path: string;
  size: number;
}>;

export type KnowledgeSnapshot = Readonly<{
  dir: string;
  files: readonly KnowledgeSnapshotFile[];
}>;

const SLACK_ID_PATTERN = /^[A-Za-z0-9]{1,64}$/;
const SAFE_FILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._ -]*$/;
const SNAPSHOT_NAME_BYTES = 24;

function isErrno(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code;
}

function validateSlackId(value: string, label: string): string {
  if (typeof value !== 'string' || !SLACK_ID_PATTERN.test(value)) {
    throw new KnowledgeError('invalid', `Invalid ${label}`);
  }
  return value;
}

export function isSafeKnowledgeFileName(name: string, maxLength = DEFAULT_KNOWLEDGE_LIMITS.maxFileNameLength): boolean {
  if (typeof name !== 'string' || name.length === 0 || name.length > maxLength) return false;
  if (name !== name.trim()) return false;
  if (name === '.' || name === '..' || name.includes('..')) return false;
  if (!SAFE_FILE_NAME_PATTERN.test(name)) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) return false;
  return true;
}

export function validateKnowledgeFileName(
  name: string,
  maxLength = DEFAULT_KNOWLEDGE_LIMITS.maxFileNameLength,
): string {
  if (!isSafeKnowledgeFileName(name, maxLength)) {
    throw new KnowledgeError(
      'invalid',
      'File name must be a plain name (letters, digits, spaces, ".", "_" or "-"), without path separators or ".."',
    );
  }
  return name;
}

function normalizeLimits(limits?: Partial<KnowledgeLimits>): KnowledgeLimits {
  const merged = { ...DEFAULT_KNOWLEDGE_LIMITS, ...limits };
  const entries: [keyof KnowledgeLimits, number][] = [
    ['maxFileBytes', merged.maxFileBytes],
    ['maxFilesPerChannel', merged.maxFilesPerChannel],
    ['maxTotalBytesPerChannel', merged.maxTotalBytesPerChannel],
    ['maxFileNameLength', merged.maxFileNameLength],
  ];
  for (const [key, value] of entries) {
    if (!Number.isInteger(value) || value < 1) {
      throw new KnowledgeError('invalid', `Invalid knowledge limit "${key}"`);
    }
  }
  if (merged.maxFileNameLength > 255) {
    throw new KnowledgeError('invalid', 'Knowledge file name limit cannot exceed 255');
  }
  return merged;
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (stat.isSymbolicLink()) {
    throw new KnowledgeError('io', 'Storage directory must not be a symlink');
  }
  if (!stat.isDirectory()) {
    throw new KnowledgeError('io', 'Storage path is not a directory');
  }
}

export class KnowledgeBase {
  private readonly store: JsonStore<KnowledgeChannelRecord>;
  private readonly filesDir: string;
  private readonly snapshotRoot: string;
  private readonly now: () => number;
  private readonly verifyMember: (input: MemberCheckInput) => Promise<boolean>;
  private readonly isAdmin: (input: AdminCheckInput) => Promise<boolean>;
  readonly limits: KnowledgeLimits;

  constructor(options: KnowledgeBaseOptions) {
    this.store = options.store;
    this.filesDir = resolve(options.filesDir);
    this.snapshotRoot = resolve(options.snapshotRoot);
    this.now = options.now;
    this.verifyMember = options.verifyMember;
    this.isAdmin = options.isAdmin;
    this.limits = normalizeLimits(options.limits);
  }

  private async requireMember(channelId: string, userId: string): Promise<void> {
    validateSlackId(channelId, 'channel id');
    validateSlackId(userId, 'user id');
    let verified = false;
    try {
      verified = (await this.verifyMember({ userId, channelId })) === true;
    } catch {
      verified = false;
    }
    if (!verified) {
      throw new KnowledgeError('access_denied', 'Only verified, non-guest members of this channel can use its knowledge files');
    }
  }

  private async requireAdmin(channelId: string, userId: string): Promise<void> {
    let allowed = false;
    try {
      allowed = (await this.isAdmin({ userId, channelId })) === true;
    } catch {
      allowed = false;
    }
    if (!allowed) {
      throw new KnowledgeError('access_denied', 'Only the uploader or a channel admin can remove this file');
    }
  }

  private channelDir(channelId: string): string {
    return join(this.filesDir, channelId);
  }

  private storedFilePath(channelId: string, fileId: string): string {
    return join(this.channelDir(channelId), fileId);
  }

  private async writeStoredFile(channelId: string, fileId: string, data: Uint8Array): Promise<void> {
    await ensurePrivateDirectory(this.filesDir);
    const directory = this.channelDir(channelId);
    await ensurePrivateDirectory(directory);
    const target = this.storedFilePath(channelId, fileId);
    if (resolve(target) !== target || !target.startsWith(`${resolve(directory)}${sep}`)) {
      throw new KnowledgeError('invalid', 'Invalid storage path');
    }

    let handle;
    try {
      handle = await openFile(
        target,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      await handle.writeFile(data);
      await handle.sync();
    } catch (error) {
      if (handle) {
        try {
          await handle.close();
        } catch {
          // Ignore close errors while handling the original failure.
        }
        handle = undefined;
      }
      try {
        await unlink(target);
      } catch {
        // File may not exist if open failed before creation.
      }
      if (error instanceof KnowledgeError) throw error;
      throw new KnowledgeError('io', 'Could not store knowledge file', { cause: error });
    } finally {
      if (handle) {
        try {
          await handle.close();
        } catch {
          // The write already completed or failed and is reported above.
        }
      }
    }
  }

  private async readStoredFile(
    channelId: string,
    record: KnowledgeFileInfo,
  ): Promise<Buffer> {
    if (!isSafeKnowledgeFileName(record.name, 255)) {
      throw new KnowledgeError('io', 'Stored knowledge file has an unsafe name');
    }
    const target = this.storedFilePath(channelId, record.id);
    const directory = this.channelDir(channelId);
    if (resolve(target) !== target || !target.startsWith(`${resolve(directory)}${sep}`)) {
      throw new KnowledgeError('io', 'Stored knowledge path escapes its channel directory');
    }

    let stat;
    try {
      stat = await lstat(target);
    } catch (error) {
      throw new KnowledgeError('io', 'Stored knowledge file is missing', { cause: error });
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new KnowledgeError('io', 'Stored knowledge file is not a regular file');
    }
    if (stat.size !== record.size || stat.size > this.limits.maxFileBytes) {
      throw new KnowledgeError('io', 'Stored knowledge file size does not match its record');
    }

    let handle;
    try {
      handle = await openFile(target, constants.O_RDONLY | constants.O_NOFOLLOW);
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size !== record.size) {
        throw new KnowledgeError('io', 'Stored knowledge file changed unexpectedly');
      }
      const data = Buffer.allocUnsafe(record.size + 1);
      let total = 0;
      while (total < data.length) {
        const { bytesRead } = await handle.read(data, total, data.length - total, total);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      if (total !== record.size) {
        throw new KnowledgeError('io', 'Stored knowledge file changed unexpectedly');
      }
      const buffer = data.subarray(0, total);
      const digest = createHash('sha256').update(buffer).digest('hex');
      if (digest !== record.sha256) {
        throw new KnowledgeError('io', 'Stored knowledge file failed its integrity check');
      }
      return Buffer.from(buffer);
    } catch (error) {
      if (error instanceof KnowledgeError) throw error;
      throw new KnowledgeError('io', 'Could not read stored knowledge file', { cause: error });
    } finally {
      if (handle) {
        try {
          await handle.close();
        } catch {
          // Read result or failure has already been determined.
        }
      }
    }
  }

  async add(
    channelId: string,
    userId: string,
    input: { name: string; content: string | Uint8Array },
  ): Promise<KnowledgeFileInfo> {
    await this.requireMember(channelId, userId);
    const name = validateKnowledgeFileName(input.name, this.limits.maxFileNameLength);
    const bytes =
      typeof input.content === 'string' ? Buffer.from(input.content, 'utf8') : input.content;
    const size = bytes.byteLength;
    if (size > this.limits.maxFileBytes) {
      throw new KnowledgeError(
        'limit',
        `File is too large (max ${this.limits.maxFileBytes} bytes)`,
      );
    }

    const id = randomBytes(16).toString('hex');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const uploadedAt = Math.max(0, Math.trunc(this.now()));
    if (!Number.isFinite(uploadedAt)) {
      throw new KnowledgeError('io', 'Invalid clock value');
    }

    const record: KnowledgeFileInfo = {
      id,
      name,
      size,
      sha256,
      uploadedBy: userId,
      uploadedAt,
    };
    let written = false;
    try {
      await this.store.mutate(async (draft) => {
        const current = draft[channelId]?.files ?? [];
        if (current.some((file) => file.name === name)) {
          throw new KnowledgeError('conflict', 'A reference file with that name already exists in this channel');
        }
        if (current.length >= this.limits.maxFilesPerChannel) {
          throw new KnowledgeError(
            'limit',
            `This channel already has the maximum of ${this.limits.maxFilesPerChannel} reference files`,
          );
        }
        const totalBytes = current.reduce((sum, file) => sum + file.size, 0);
        if (totalBytes + size > this.limits.maxTotalBytesPerChannel) {
          throw new KnowledgeError(
            'limit',
            `Channel reference files would exceed the ${this.limits.maxTotalBytesPerChannel} byte total limit`,
          );
        }

        await this.writeStoredFile(channelId, id, bytes);
        written = true;
        draft[channelId] = { files: [...current, record] };
      });
      return { ...record };
    } catch (error) {
      if (written) {
        try {
          await unlink(this.storedFilePath(channelId, id));
        } catch {
          // Best effort cleanup after metadata commit failure.
        }
      }
      throw error;
    }
  }

  async list(channelId: string, userId: string): Promise<KnowledgeFileInfo[]> {
    await this.requireMember(channelId, userId);
    const files = this.store.get(channelId)?.files ?? [];
    return files
      .map((file) => ({ ...file }))
      .sort((a, b) => a.uploadedAt - b.uploadedAt || a.name.localeCompare(b.name));
  }

  async remove(
    channelId: string,
    userId: string,
    name: string,
  ): Promise<KnowledgeFileInfo> {
    await this.requireMember(channelId, userId);
    validateKnowledgeFileName(name, this.limits.maxFileNameLength);

    let removed: KnowledgeFileInfo | undefined;
    try {
      await this.store.mutate(async (draft) => {
        const current = draft[channelId]?.files ?? [];
        const target = current.find((file) => file.name === name);
        if (!target) {
          throw new KnowledgeError('not_found', 'Reference file not found in this channel');
        }
        // Authorization is checked inside the serialized mutation so it cannot go stale.
        if (target.uploadedBy !== userId) {
          await this.requireAdmin(channelId, userId);
        }
        draft[channelId] = { files: current.filter((file) => file.id !== target.id) };
        removed = { ...target };
      });
    } catch (error) {
      if (error instanceof KnowledgeError) throw error;
      throw new KnowledgeError('io', 'Could not remove knowledge file', { cause: error });
    }
    if (!removed) {
      throw new KnowledgeError('not_found', 'Reference file not found in this channel');
    }

    try {
      await unlink(this.storedFilePath(channelId, removed.id));
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) {
        throw new KnowledgeError('io', 'Reference file was removed from the index but its data could not be deleted', {
          cause: error,
        });
      }
    }
    return { ...removed };
  }

  /**
   * Build a read-only copy of the channel's reference files in a fresh,
   * unguessable directory, run `fn`, and always remove the directory afterwards.
   */
  async withSnapshot<T>(
    channelId: string,
    userId: string,
    fn: (snapshot: KnowledgeSnapshot) => Promise<T> | T,
  ): Promise<T> {
    await this.requireMember(channelId, userId);
    const records = [...(this.store.get(channelId)?.files ?? [])].sort((a, b) =>
      a.name.localeCompare(b.name),
    );

    await ensurePrivateDirectory(this.snapshotRoot);
    const directoryName = randomBytes(SNAPSHOT_NAME_BYTES).toString('hex');
    const dir = join(this.snapshotRoot, directoryName);
    const resolvedRoot = resolve(this.snapshotRoot);
    if (resolve(dir) !== dir || !dir.startsWith(`${resolvedRoot}${sep}`)) {
      throw new KnowledgeError('io', 'Invalid snapshot path');
    }
    await mkdir(dir, { mode: 0o700 });

    try {
      const files: KnowledgeSnapshotFile[] = [];
      for (const record of records) {
        const data = await this.readStoredFile(channelId, record);
        const name = validateKnowledgeFileName(record.name, this.limits.maxFileNameLength);
        const destination = join(dir, name);
        if (resolve(destination) !== destination || !destination.startsWith(`${dir}${sep}`)) {
          throw new KnowledgeError('io', 'Snapshot path escapes its directory');
        }
        const handle = await openFile(
          destination,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o400,
        );
        try {
          await handle.writeFile(data);
          await handle.chmod(0o400);
        } finally {
          await handle.close();
        }
        files.push({ name, path: destination, size: data.byteLength });
      }
      await chmod(dir, 0o500);
      const snapshot: KnowledgeSnapshot = Object.freeze({
        dir,
        files: Object.freeze(files.map((file) => Object.freeze({ ...file }))),
      });
      return await fn(snapshot);
    } finally {
      try {
        await chmod(dir, 0o700);
      } catch {
        // Directory may not exist if creation failed; rm below is best effort.
      }
      try {
        await rm(dir, { recursive: true, force: true });
      } catch {
        // Snapshot cleanup is best effort; the directory name is unguessable.
      }
    }
  }
}

export function createKnowledgeBase(options: KnowledgeBaseOptions): KnowledgeBase {
  return new KnowledgeBase(options);
}

export type SlackUsersInfoResult = {
  ok?: boolean;
  user?: {
    id?: string;
    deleted?: boolean;
    is_bot?: boolean;
    is_app_user?: boolean;
    is_restricted?: boolean;
    is_ultra_restricted?: boolean;
    is_stranger?: boolean;
    team_id?: string;
  };
};

export type SlackConversationsMembersResult = {
  ok?: boolean;
  members?: string[];
  response_metadata?: { next_cursor?: string };
};

export type SlackMemberLookupClient = {
  users: {
    info(options: { user: string }): Promise<SlackUsersInfoResult>;
  };
  conversations: {
    members(options: {
      channel: string;
      limit?: number;
      cursor?: string;
    }): Promise<SlackConversationsMembersResult>;
  };
};

export type SlackMemberVerifierOptions = {
  client: SlackMemberLookupClient;
  /** When set, the user must belong to this Slack workspace/team. */
  teamId?: string;
  pageSize?: number;
  maxPages?: number;
};

/**
 * Build a fail-closed verifier that checks a user is an active, non-bot,
 * non-guest member of a workspace and of the given channel.
 */
export function createSlackMemberVerifier(
  options: SlackMemberVerifierOptions,
): (input: MemberCheckInput) => Promise<boolean> {
  const pageSize = Math.min(Math.max(Math.trunc(options.pageSize ?? 200), 1), 1000);
  const maxPages = Math.max(Math.trunc(options.maxPages ?? 50), 1);

  return async ({ userId, channelId }: MemberCheckInput): Promise<boolean> => {
    if (!SLACK_ID_PATTERN.test(userId) || !SLACK_ID_PATTERN.test(channelId)) return false;
    try {
      const info = await options.client.users.info({ user: userId });
      if (!info.ok || !info.user) return false;
      const user = info.user;
      if (user.id !== userId) return false;
      if (
        user.deleted ||
        user.is_bot ||
        user.is_app_user ||
        user.is_restricted ||
        user.is_ultra_restricted ||
        user.is_stranger
      ) {
        return false;
      }
      if (options.teamId && user.team_id !== options.teamId) return false;

      let cursor: string | undefined;
      let previousCursor: string | undefined;
      for (let page = 0; page < maxPages; page += 1) {
        const response = await options.client.conversations.members({
          channel: channelId,
          limit: pageSize,
          ...(cursor ? { cursor } : {}),
        });
        if (!response.ok || !Array.isArray(response.members)) return false;
        if (response.members.includes(userId)) return true;
        const next = response.response_metadata?.next_cursor;
        if (!next || next === previousCursor || next === cursor) return false;
        previousCursor = cursor;
        cursor = next;
      }
      return false;
    } catch {
      return false;
    }
  };
}
