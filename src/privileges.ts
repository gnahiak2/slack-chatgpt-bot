import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  open as openFile,
  realpath,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { WorkspaceFs, WorkspaceStat } from './slack/tools';
import { JsonStore } from './store';

export const DEFAULT_UID_BASE = 20_000;
export const DEFAULT_UID_MAX = 59_999;

const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_HELPER_STDOUT_BYTES = 128 * 1024 * 1024;
const MAX_HELPER_STDERR_BYTES = 64 * 1024;

export type UserPrivileges = {
  uid?: number;
  gid?: number;
};

export type UidRecord = {
  uid: number;
  gid: number;
};

export type UidAllocator = {
  get(userId: string): UidRecord | undefined;
  allocate(userId: string): Promise<UidRecord>;
};

export type SnapshotFile = {
  name: string;
  path: string;
};

export type SnapshotLike = {
  dir: string;
  files: readonly SnapshotFile[];
};

export type UserRuntime = {
  userId: string;
  uid?: number;
  gid?: number;
  workspaceDir: string;
  codexHome: string;
  workspaceFs: WorkspaceFs;
  prepareAttachments(runId: string): Promise<string>;
  writeWorkspaceFile(path: string, data: Uint8Array): Promise<void>;
  claimSnapshot(snapshot: SnapshotLike): Promise<void>;
};

export type PrivilegesService = {
  readonly isRoot: boolean;
  forUser(userId: string): Promise<UserRuntime>;
};

export type PrivilegesServiceOptions = {
  agentStateDir: string;
  workspacesDir: string;
  /** Overrides process.getuid() === 0 detection; tests use false. */
  isRoot?: boolean;
  uidBase?: number;
  uidMax?: number;
  /** Exercise the helper process even without a uid (test hook). */
  forceHelper?: boolean;
  /** Invoked after path validation and before opening it (test hook). */
  beforeOpen?: (path: string) => void | Promise<void>;
};

export type UidAllocatorOptions = {
  filePath: string;
  baseUid?: number;
  maxUid?: number;
};

const uidRecordSchema = z
  .object({
    uid: z.number().int().min(1).max(2_147_483_647),
    gid: z.number().int().min(1).max(2_147_483_647),
  })
  .strict();

function isErrno(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code;
}

export function validateUserIdForPath(userId: string): string {
  if (typeof userId !== 'string' || !USER_ID_PATTERN.test(userId)) {
    throw new Error('Invalid user id for private paths');
  }
  return userId;
}

export function userWorkspaceDir(workspacesDir: string, userId: string): string {
  validateUserIdForPath(userId);
  return join(resolve(workspacesDir), userId);
}

export function userCodexHome(agentStateDir: string, userId: string): string {
  validateUserIdForPath(userId);
  return join(resolve(agentStateDir), 'codex-homes', userId);
}

function validateUidRange(baseUid: number, maxUid: number): void {
  if (!Number.isInteger(baseUid) || !Number.isInteger(maxUid) || baseUid < 1 || maxUid < baseUid) {
    throw new RangeError('Invalid uid range');
  }
}

function validateUniqueRecords(records: Record<string, UidRecord>): void {
  const usedUids = new Set<number>();
  const usedGids = new Set<number>();
  for (const record of Object.values(records)) {
    if (usedUids.has(record.uid) || usedGids.has(record.gid)) {
      throw new Error('Duplicate uid/gid in privilege store');
    }
    usedUids.add(record.uid);
    usedGids.add(record.gid);
  }
}

/**
 * Durable per-user uid/gid allocator. Values are never reused: records are
 * persisted before the uid is used for a run.
 */
export function createUidAllocator(options: UidAllocatorOptions): UidAllocator {
  if (typeof options?.filePath !== 'string' || options.filePath.length === 0) {
    throw new Error('filePath is required');
  }
  const baseUid = options.baseUid ?? DEFAULT_UID_BASE;
  const maxUid = options.maxUid ?? DEFAULT_UID_MAX;
  validateUidRange(baseUid, maxUid);
  const store = new JsonStore<UidRecord>({
    name: 'privileges',
    filePath: options.filePath,
    schema: uidRecordSchema,
  });
  validateUniqueRecords(store.snapshot());

  return {
    get(userId: string): UidRecord | undefined {
      validateUserIdForPath(userId);
      const record = store.get(userId);
      return record ? { uid: record.uid, gid: record.gid } : undefined;
    },
    async allocate(userId: string): Promise<UidRecord> {
      validateUserIdForPath(userId);
      let allocated: UidRecord | undefined;
      await store.mutate((draft) => {
        validateUniqueRecords(draft);
        const existing = draft[userId];
        if (existing) {
          allocated = { uid: existing.uid, gid: existing.gid };
          return;
        }
        const usedUids = new Set<number>();
        const usedGids = new Set<number>();
        for (const record of Object.values(draft)) {
          usedUids.add(record.uid);
          usedGids.add(record.gid);
        }
        let candidate = baseUid;
        while (
          candidate <= maxUid &&
          (usedUids.has(candidate) || usedGids.has(candidate))
        ) {
          candidate += 1;
        }
        if (candidate > maxUid) {
          throw new Error('No unique user uid is available');
        }
        draft[userId] = { uid: candidate, gid: candidate };
        allocated = { uid: candidate, gid: candidate };
      });
      if (!allocated) throw new Error('Could not allocate a user uid');
      return allocated;
    },
  };
}

function isInsideRoot(root: string, candidate: string): string {
  if (typeof root !== 'string' || root.length === 0 || root.includes('\0')) {
    throw new Error('Invalid workspace root');
  }
  if (typeof candidate !== 'string' || candidate.length === 0 || candidate.includes('\0')) {
    throw new Error('Invalid workspace path');
  }
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(candidate);
  const rel = relative(resolvedRoot, resolvedCandidate);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error('Path escapes the agent workspace');
  }
  return resolvedCandidate;
}

async function parentRealWithin(root: string, candidate: string): Promise<void> {
  const realRoot = await realpath(root);
  const realParent = await realpath(dirname(candidate));
  if (realParent !== realRoot && !realParent.startsWith(`${realRoot}${sep}`)) {
    throw new Error('Path escapes the agent workspace');
  }
}

async function directLstat(root: string, path: string): Promise<WorkspaceStat> {
  const candidate = isInsideRoot(root, path);
  const stat = await lstat(candidate);
  return {
    isFile: stat.isFile(),
    isSymbolicLink: stat.isSymbolicLink(),
    size: stat.size,
  };
}

async function directRealpath(root: string, path: string): Promise<string> {
  const candidate = isInsideRoot(root, path);
  return await realpath(candidate);
}

async function directReadFile(
  root: string,
  path: string,
  maxBytes: number,
): Promise<Uint8Array> {
  const candidate = isInsideRoot(root, path);
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new Error('Invalid read limit');
  }
  await parentRealWithin(root, candidate);
  const handle = await openFile(candidate, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('Path is not a regular file');
    if (stat.size > maxBytes) throw new Error('File exceeds the read limit');
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return new Uint8Array(buffer.subarray(0, offset));
  } finally {
    await handle.close();
  }
}

async function directWriteFile(
  root: string,
  path: string,
  data: Uint8Array,
): Promise<void> {
  const candidate = isInsideRoot(root, path);
  await parentRealWithin(root, candidate);
  const handle = await openFile(
    candidate,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

const HELPER_SOURCE = String.raw`
const fs = require('node:fs');
const fsp = fs.promises;
const pathMod = require('node:path');

function ensureInside(root, p) {
  if (typeof root !== 'string' || root.length === 0 || root.includes('\0')) {
    throw new Error('Invalid workspace root');
  }
  if (typeof p !== 'string' || p.length === 0 || p.includes('\0')) {
    throw new Error('Invalid workspace path');
  }
  const r = pathMod.resolve(root);
  const q = pathMod.resolve(p);
  const rel = pathMod.relative(r, q);
  if (rel === '..' || rel.startsWith('..' + pathMod.sep) || pathMod.isAbsolute(rel)) {
    throw new Error('Path escapes the agent workspace');
  }
  return q;
}

async function parentRealWithin(root, p) {
  const realRoot = await fsp.realpath(root);
  const realParent = await fsp.realpath(pathMod.dirname(p));
  if (realParent !== realRoot && !realParent.startsWith(realRoot + pathMod.sep)) {
    throw new Error('Path escapes the agent workspace');
  }
}

(async () => {
  const op = process.argv[1];
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  let result;
  if (op === 'lstat') {
    const p = ensureInside(input.root, input.path);
    const st = await fsp.lstat(p);
    result = { isFile: st.isFile(), isSymbolicLink: st.isSymbolicLink(), size: st.size };
  } else if (op === 'realpath') {
    const p = ensureInside(input.root, input.path);
    result = await fsp.realpath(p);
  } else if (op === 'readFile') {
    const p = ensureInside(input.root, input.path);
    if (!Number.isInteger(input.maxBytes) || input.maxBytes < 0) throw new Error('Invalid read limit');
    await parentRealWithin(input.root, p);
    const h = await fsp.open(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const st = await h.stat();
      if (!st.isFile()) throw new Error('Path is not a regular file');
      if (st.size > input.maxBytes) throw new Error('File exceeds the read limit');
      const buf = Buffer.alloc(st.size);
      let off = 0;
      while (off < buf.length) {
        const r = await h.read(buf, off, buf.length - off, null);
        if (r.bytesRead === 0) break;
        off += r.bytesRead;
      }
      result = Buffer.from(buf.subarray(0, off)).toString('base64');
    } finally {
      await h.close();
    }
  } else if (op === 'writeFile') {
    const p = ensureInside(input.root, input.path);
    await parentRealWithin(input.root, p);
    const data = Buffer.from(input.data, 'base64');
    const h = await fsp.open(p, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o600);
    try {
      await h.writeFile(data);
      await h.sync();
    } finally {
      await h.close();
    }
    result = true;
  } else if (op === 'ensureDir') {
    const p = ensureInside(input.root, input.path);
    if (!Number.isInteger(input.mode) || input.mode < 0 || input.mode > 0o777) {
      throw new Error('Invalid directory mode');
    }
    let st;
    try {
      st = await fsp.lstat(p);
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error('Refusing to use non-directory or symlink');
      }
    } else {
      await parentRealWithin(input.root, p);
      await fsp.mkdir(p, { mode: input.mode });
    }
    const dir = await fsp.open(
      p,
      fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0) | fs.constants.O_NOFOLLOW,
    );
    try {
      const dirStat = await dir.stat();
      if (!dirStat.isDirectory()) throw new Error('Path is not a directory');
      await dir.chmod(input.mode);
    } finally {
      await dir.close();
    }
    result = true;
  } else if (op === 'writeConfig') {
    const home = ensureInside(input.root, input.root);
    const homeStat = await fsp.lstat(home);
    if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) {
      throw new Error('Codex home is not a real directory');
    }
    if (typeof input.content !== 'string') throw new Error('Invalid config content');
    const destination = ensureInside(input.root, pathMod.join(input.root, 'config.toml'));
    const temp = ensureInside(
      input.root,
      pathMod.join(
        input.root,
        '.config.toml.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(16).slice(2) + '.tmp',
      ),
    );
    let h;
    try {
      h = await fsp.open(
        temp,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
        0o600,
      );
      await h.writeFile(input.content, 'utf8');
      await h.sync().catch(() => {});
      await h.chmod(0o600);
      await h.close();
      h = undefined;
      await fsp.rename(temp, destination);
    } catch (error) {
      try {
        await h?.close();
      } catch {}
      try {
        await fsp.unlink(temp);
      } catch {}
      throw error;
    }
    result = true;
  } else {
    throw new Error('Unknown helper operation');
  }
  process.stdout.write(JSON.stringify(result));
})().catch((error) => {
  process.stderr.write(String(error && error.message ? error.message : error));
  process.exit(1);
});
`;

function runHelper(
  root: string,
  op: 'lstat' | 'realpath' | 'readFile' | 'writeFile' | 'ensureDir' | 'writeConfig',
  payload: Record<string, unknown>,
  privileges: UserPrivileges,
): Promise<unknown> {
  const { promise, resolve: resolvePromise, reject } = Promise.withResolvers<unknown>();
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    LANG: 'C',
    LC_ALL: 'C',
    NO_COLOR: '1',
  };
  const child = spawn(process.execPath, ['-e', HELPER_SOURCE, op], {
    cwd: '/',
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(privileges.uid !== undefined && privileges.gid !== undefined
      ? { uid: privileges.uid, gid: privileges.gid }
      : {}),
  });
  let settled = false;
  const finish = (error: unknown, value?: unknown): void => {
    if (settled) return;
    settled = true;
    if (error !== undefined) reject(error);
    else resolvePromise(value);
  };
  const stdoutChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBytes += chunk.byteLength;
    if (stdoutBytes > MAX_HELPER_STDOUT_BYTES) {
      child.kill('SIGKILL');
      finish(new Error('Helper process output exceeded limit'));
      return;
    }
    stdoutChunks.push(chunk);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    if (stderr.length < MAX_HELPER_STDERR_BYTES) {
      stderr += chunk.toString('utf8').slice(0, MAX_HELPER_STDERR_BYTES - stderr.length);
    }
  });
  child.on('error', (error) => finish(error));
  child.stdin.on('error', () => {
    // The child may exit before accepting all input; close reports the error.
  });
  child.on('close', (code) => {
    if (settled) return;
    if (code !== 0) {
      finish(new Error(stderr.trim() || `Workspace helper exited with code ${code ?? 'unknown'}`));
      return;
    }
    const text = Buffer.concat(stdoutChunks).toString('utf8');
    try {
      finish(undefined, JSON.parse(text) as unknown);
    } catch (error) {
      finish(error);
    }
  });
  child.stdin.end(JSON.stringify({ root, ...payload }));
  return promise;
}

export async function writeCodexConfigAsUser(
  codexHome: string,
  content: string,
  privileges: UserPrivileges,
): Promise<void> {
  if (
    typeof codexHome !== 'string' ||
    !isAbsolute(codexHome) ||
    codexHome.includes('\0')
  ) {
    throw new Error('codexHome must be an absolute path');
  }
  if (typeof content !== 'string') {
    throw new Error('Invalid config content');
  }
  if (
    privileges.uid === undefined ||
    privileges.gid === undefined ||
    !Number.isInteger(privileges.uid) ||
    !Number.isInteger(privileges.gid) ||
    privileges.uid < 1 ||
    privileges.gid < 1
  ) {
    throw new Error('Valid uid and gid are required to write Codex config');
  }
  const result = await runHelper(codexHome, 'writeConfig', { content }, privileges);
  if (result !== true) throw new Error('Invalid helper response');
}

function createWorkspaceOps(
  root: string,
  privileges: UserPrivileges,
  useHelper: boolean,
): {
  lstat(path: string): Promise<WorkspaceStat>;
  realpath(path: string): Promise<string>;
  readFile(path: string, maxBytes: number): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
} {
  if (!useHelper) {
    return {
      lstat: (path) => directLstat(root, path),
      realpath: (path) => directRealpath(root, path),
      readFile: (path, maxBytes) => directReadFile(root, path, maxBytes),
      writeFile: (path, data) => directWriteFile(root, path, data),
    };
  }
  return {
    async lstat(path: string): Promise<WorkspaceStat> {
      const result = await runHelper(root, 'lstat', { path }, privileges);
      if (!result || typeof result !== 'object') throw new Error('Invalid helper response');
      const record = result as Record<string, unknown>;
      if (
        typeof record.isFile !== 'boolean' ||
        typeof record.isSymbolicLink !== 'boolean' ||
        typeof record.size !== 'number'
      ) {
        throw new Error('Invalid helper response');
      }
      return {
        isFile: record.isFile,
        isSymbolicLink: record.isSymbolicLink,
        size: record.size,
      };
    },
    async realpath(path: string): Promise<string> {
      const result = await runHelper(root, 'realpath', { path }, privileges);
      if (typeof result !== 'string') throw new Error('Invalid helper response');
      return result;
    },
    async readFile(path: string, maxBytes: number): Promise<Uint8Array> {
      const result = await runHelper(root, 'readFile', { path, maxBytes }, privileges);
      if (typeof result !== 'string') throw new Error('Invalid helper response');
      return new Uint8Array(Buffer.from(result, 'base64'));
    },
    async writeFile(path: string, data: Uint8Array): Promise<void> {
      const base64 = Buffer.from(data).toString('base64');
      await runHelper(root, 'writeFile', { path, data: base64 }, privileges);
    },
  };
}

async function ensureRealDirectory(
  path: string,
  mode: number,
  owner?: UserPrivileges,
  beforeOpen?: (path: string) => void | Promise<void>,
): Promise<void> {
  const resolved = resolve(path);
  let stat;
  try {
    stat = await lstat(resolved);
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) throw error;
  }
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Refusing to use non-directory or symlink for ${resolved}`);
    }
  } else {
    await mkdir(resolved, { recursive: true, mode });
  }
  if (beforeOpen) await beforeOpen(resolved);
  const directory = await openFile(
    resolved,
    constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | constants.O_NOFOLLOW,
  );
  try {
    const directoryStat = await directory.stat();
    if (!directoryStat.isDirectory()) {
      throw new Error(`Refusing to use non-directory or symlink for ${resolved}`);
    }
    await directory.chmod(mode);
    if (owner?.uid !== undefined && owner.gid !== undefined) {
      await directory.chown(owner.uid, owner.gid);
    }
  } finally {
    await directory.close();
  }
}

async function chmodDirectoryNoFollow(path: string, mode: number): Promise<void> {
  const resolved = resolve(path);
  const directory = await openFile(
    resolved,
    constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | constants.O_NOFOLLOW,
  );
  try {
    const stat = await directory.stat();
    if (!stat.isDirectory()) {
      throw new Error(`Refusing to use non-directory or symlink for ${resolved}`);
    }
    await directory.chmod(mode);
  } finally {
    await directory.close();
  }
}

async function ensureTraversableParent(
  startDir: string,
  stopDir: string,
): Promise<void> {
  let current = resolve(startDir);
  const stop = resolve(stopDir);
  const inside = current === stop || current.startsWith(`${stop}${sep}`);
  if (inside) {
    for (;;) {
      await chmodDirectoryNoFollow(current, 0o711);
      if (current === stop) break;
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  } else {
    await chmodDirectoryNoFollow(current, 0o711);
  }
}

export async function claimKnowledgeSnapshot(
  snapshot: SnapshotLike,
  stateRoot: string,
  privileges: UserPrivileges,
  beforeOpen?: (path: string) => void | Promise<void>,
): Promise<void> {
  const dir = resolve(snapshot.dir);
  const dirStat = await lstat(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error('Knowledge snapshot is not a real directory');
  }
  const files: { path: string }[] = [];
  for (const file of snapshot.files) {
    const candidate = isInsideRoot(dir, file.path);
    const stat = await lstat(candidate);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error('Knowledge snapshot file is not a regular file');
    }
    files.push({ path: candidate });
  }
  const uid = privileges.uid;
  const gid = privileges.gid;
  if (uid === undefined || gid === undefined) return;
  await ensureTraversableParent(dirname(dir), stateRoot);
  if (beforeOpen) await beforeOpen(dir);
  const dirHandle = await openFile(
    dir,
    constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | constants.O_NOFOLLOW,
  );
  try {
    const fdDirStat = await dirHandle.stat();
    if (!fdDirStat.isDirectory()) {
      throw new Error('Knowledge snapshot is not a real directory');
    }
    for (const file of files) {
      if (beforeOpen) await beforeOpen(file.path);
      const fileHandle = await openFile(
        file.path,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        const stat = await fileHandle.stat();
        if (!stat.isFile()) {
          throw new Error('Knowledge snapshot file is not a regular file');
        }
        await fileHandle.chown(uid, gid);
        await fileHandle.chmod(0o400);
      } finally {
        await fileHandle.close();
      }
    }
    await dirHandle.chown(uid, gid);
    await dirHandle.chmod(0o500);
  } finally {
    await dirHandle.close();
  }
}

export function createPrivilegesService(
  options: PrivilegesServiceOptions,
): PrivilegesService {
  if (typeof options?.agentStateDir !== 'string' || options.agentStateDir.length === 0) {
    throw new Error('agentStateDir is required');
  }
  if (typeof options.workspacesDir !== 'string' || options.workspacesDir.length === 0) {
    throw new Error('workspacesDir is required');
  }
  const detectedRoot =
    typeof process.getuid === 'function' && process.getuid() === 0;
  const isRoot = options.isRoot ?? detectedRoot;
  const forceHelper = options.forceHelper === true;
  const beforeOpen = options.beforeOpen;
  const stateRoot = resolve(options.agentStateDir);
  const workspaceRoot = resolve(options.workspacesDir);
  const allocator = createUidAllocator({
    filePath: join(stateRoot, 'user-uids.json'),
    ...(options.uidBase === undefined ? {} : { baseUid: options.uidBase }),
    ...(options.uidMax === undefined ? {} : { maxUid: options.uidMax }),
  });
  const baseMode = isRoot ? 0o711 : 0o700;

  return {
    isRoot,
    async forUser(userId: string): Promise<UserRuntime> {
      validateUserIdForPath(userId);
      await ensureRealDirectory(workspaceRoot, baseMode, undefined, beforeOpen);
      await ensureRealDirectory(stateRoot, baseMode, undefined, beforeOpen);
      await ensureRealDirectory(
        join(stateRoot, 'codex-homes'),
        baseMode,
        undefined,
        beforeOpen,
      );

      let uid: number | undefined;
      let gid: number | undefined;
      if (isRoot) {
        const record = await allocator.allocate(userId);
        uid = record.uid;
        gid = record.gid;
      }
      const privileges: UserPrivileges = { uid, gid };
      const workspaceDir = userWorkspaceDir(workspaceRoot, userId);
      const codexHome = userCodexHome(stateRoot, userId);

      await ensureRealDirectory(workspaceDir, 0o700, privileges, beforeOpen);
      await ensureRealDirectory(codexHome, 0o700, privileges, beforeOpen);

      const ops = createWorkspaceOps(
        workspaceDir,
        privileges,
        forceHelper || uid !== undefined,
      );

      return {
        userId,
        ...(uid === undefined ? {} : { uid }),
        ...(gid === undefined ? {} : { gid }),
        workspaceDir,
        codexHome,
        workspaceFs: {
          lstat: (path) => ops.lstat(path),
          realpath: (path) => ops.realpath(path),
          readFile: (path, maxBytes) => ops.readFile(path, maxBytes),
        },
        async prepareAttachments(runId: string): Promise<string> {
          if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) {
            throw new Error('Invalid run id for attachments');
          }
          const attachmentsRoot = join(workspaceDir, 'attachments');
          const runDir = join(attachmentsRoot, runId);
          if (forceHelper || (uid !== undefined && gid !== undefined)) {
            await runHelper(
              workspaceDir,
              'ensureDir',
              { path: 'attachments', mode: 0o700 },
              privileges,
            );
            await runHelper(
              workspaceDir,
              'ensureDir',
              { path: `attachments/${runId}`, mode: 0o700 },
              privileges,
            );
          } else {
            await ensureRealDirectory(attachmentsRoot, 0o700, privileges, beforeOpen);
            await ensureRealDirectory(runDir, 0o700, privileges, beforeOpen);
          }
          return runDir;
        },
        async writeWorkspaceFile(path: string, data: Uint8Array): Promise<void> {
          if (!(data instanceof Uint8Array)) {
            throw new Error('Invalid file data');
          }
          await ops.writeFile(path, data);
        },
        async claimSnapshot(snapshot: SnapshotLike): Promise<void> {
          await claimKnowledgeSnapshot(snapshot, stateRoot, privileges, beforeOpen);
        },
      };
    },
  };
}
