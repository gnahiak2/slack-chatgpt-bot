import { Buffer } from 'node:buffer';
import { readdir, readFile } from 'node:fs/promises';
import { z } from 'zod';

/** Minimal child-process surface needed by the JSON-RPC client. */
export type RpcChildProcess = {
  stdin: {
    write(chunk: string): unknown;
    end?(): unknown;
    on?(event: 'error', listener: (error: Error) => void): unknown;
  };
  stdout: {
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  };
  stderr: {
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  };
  pid?: number;
  exitCode: number | null;
  kill(signal?: NodeJS.Signals | number): unknown;
  on(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
};

export type RpcId = number | string;

export type RpcErrorPayload = {
  code?: unknown;
  message?: unknown;
  data?: unknown;
};

export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(message: string, code = -32000, data?: unknown) {
    super(message);
    this.name = 'RpcError';
    this.code = Number.isFinite(code) ? code : -32000;
    this.data = data;
  }
}

export class RpcTimeoutError extends Error {
  constructor(method: string, timeoutMs: number) {
    super(`RPC request "${method}" timed out after ${timeoutMs}ms`);
    this.name = 'RpcTimeoutError';
  }
}

export class RpcClosedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RpcClosedError';
  }
}

export class RpcProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RpcProtocolError';
  }
}

export type RpcExitInfo = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  /** Present when the connection failed before the child exited. */
  error?: Error;
};

export type JsonRpcClientOptions = {
  child: RpcChildProcess;
  /** Maximum bytes accepted for one JSON-RPC line before failing closed. */
  maxLineBytes?: number;
  /** Maximum bytes of stderr retained for diagnostics. */
  maxStderrBytes?: number;
  /** Default per-request timeout. 0 disables the timeout. */
  requestTimeoutMs?: number;
  onNotification?: (method: string, params: unknown) => void;
  onRequest?: (method: string, params: unknown) => unknown | Promise<unknown>;
  onExit?: (info: RpcExitInfo) => void;
};

export type RpcRequestOptions = {
  timeoutMs?: number;
};

type PendingRequest = {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
};

const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 16 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

const rpcErrorMessageSchema = z.object({
  code: z.number().optional(),
  message: z.string().optional(),
  data: z.unknown().optional(),
});

const rpcMessageSchema = z.object({
  id: z.union([z.string(), z.number()]).nullish(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});

/** Kill the child's whole process group when possible, falling back to the child. */
export function killProcessGroup(
  child: RpcChildProcess,
  signal: NodeJS.Signals = 'SIGKILL',
): void {
  const pid = child.pid;
  if (typeof pid === 'number' && pid > 0 && process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to signalling the process directly.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Already gone.
  }
}

export type ProcessEntry = {
  pid: number;
  uid: number;
};

function isProcErrno(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return (
    code === 'ENOENT' ||
    code === 'ESRCH' ||
    code === 'EACCES' ||
    code === 'EPERM' ||
    code === 'ENOTDIR'
  );
}

/**
 * List running processes from procfs with every uid they currently carry.
 * A process may appear more than once when its real, effective, saved or
 * filesystem uid differs. Missing procfs entries are treated as races.
 */
export async function listProcProcesses(
  procRoot = '/proc',
): Promise<ProcessEntry[]> {
  let dirEntries;
  try {
    dirEntries = await readdir(procRoot, { withFileTypes: true });
  } catch (error) {
    if (isProcErrno(error)) return [];
    throw error;
  }
  const entries: ProcessEntry[] = [];
  for (const dirent of dirEntries) {
    if (!dirent.isDirectory() || !/^\d+$/.test(dirent.name)) continue;
    const pid = Number(dirent.name);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    let status: string;
    try {
      status = await readFile(`${procRoot}/${dirent.name}/status`, 'utf8');
    } catch (error) {
      if (isProcErrno(error)) continue;
      throw error;
    }
    const match = /^Uid:\s+(.+)$/m.exec(status);
    const uidLine = match?.[1];
    if (!uidLine) continue;
    const seen = new Set<number>();
    for (const raw of uidLine.split(/\s+/)) {
      const uid = Number(raw);
      if (!Number.isInteger(uid) || uid < 0 || seen.has(uid)) continue;
      seen.add(uid);
      entries.push({ pid, uid });
    }
  }
  return entries;
}

export type KillProcessesByUidOptions = {
  minUid: number;
  maxUid: number;
  listProcesses?: () =>
    | readonly ProcessEntry[]
    | Promise<readonly ProcessEntry[]>;
  killProcess?: (pid: number, signal: NodeJS.Signals | number) => void;
  maxRounds?: number;
  retryDelayMs?: number;
  /** Stop early if a new launch for the same uid became active. */
  shouldContinue?: () => boolean;
};

function waitMs(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/**
 * Signal every process owned by uid, repeating a bounded number of times so
 * descendants that escaped the process group (for example via setsid) are
 * also reaped. uid 0 and uids outside the allocated range are never signalled.
 */
export async function killProcessesByUid(
  uid: number,
  options: KillProcessesByUidOptions,
): Promise<void> {
  if (
    !Number.isInteger(uid) ||
    uid <= 0 ||
    !Number.isInteger(options.minUid) ||
    !Number.isInteger(options.maxUid) ||
    options.minUid < 1 ||
    options.maxUid < options.minUid ||
    uid < options.minUid ||
    uid > options.maxUid
  ) {
    return;
  }
  const listProcesses =
    options.listProcesses ?? (() => listProcProcesses());
  const killProcess =
    options.killProcess ??
    ((pid: number, signal: NodeJS.Signals | number) => {
      process.kill(pid, signal);
    });
  const maxRounds = Math.max(
    1,
    Math.min(10, Math.floor(options.maxRounds ?? 4)),
  );
  const retryDelayMs = options.retryDelayMs ?? 10;
  for (let round = 0; round < maxRounds; round += 1) {
    if (options.shouldContinue && !options.shouldContinue()) return;
    let entries: readonly ProcessEntry[];
    try {
      entries = await listProcesses();
    } catch {
      return;
    }
    const pids = new Set<number>();
    for (const entry of entries) {
      if (entry.uid !== uid) continue;
      if (
        !Number.isInteger(entry.pid) ||
        entry.pid <= 1 ||
        entry.pid === process.pid
      ) {
        continue;
      }
      pids.add(entry.pid);
    }
    if (pids.size === 0) return;
    for (const pid of pids) {
      if (options.shouldContinue && !options.shouldContinue()) return;
      try {
        killProcess(pid, 'SIGKILL');
      } catch {
        // The process may already be gone or unkillable; retry next round.
      }
    }
    if (round < maxRounds - 1 && retryDelayMs > 0) {
      await waitMs(retryDelayMs);
    }
  }
}

/**
 * Newline-delimited JSON-RPC 2.0 client over a child process's stdio.
 *
 * Pending requests reject on timeout, protocol failure, and process exit.
 * Input lines and retained stderr are bounded; exceeding either bound fails
 * closed rather than buffering unbounded data.
 */
export class JsonRpcClient {
  private readonly child: RpcChildProcess;
  private readonly maxLineBytes: number;
  private readonly maxStderrBytes: number;
  private readonly defaultTimeoutMs: number;
  private readonly onNotification:
    | ((method: string, params: unknown) => void)
    | undefined;
  private readonly onRequest:
    | ((method: string, params: unknown) => unknown | Promise<unknown>)
    | undefined;
  private readonly onExit: ((info: RpcExitInfo) => void) | undefined;

  private pending = new Map<RpcId, PendingRequest>();
  private nextId = 1;
  private lineBuffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private stderrBuffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private stderrTruncated = false;
  private closed = false;
  private readonly exitPromise: Promise<void>;
  private resolveExit: () => void = () => {};

  constructor(options: JsonRpcClientOptions) {
    this.child = options.child;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.maxStderrBytes = options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;
    this.defaultTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.onNotification = options.onNotification;
    this.onRequest = options.onRequest;
    this.onExit = options.onExit;

    const { promise, resolve } = Promise.withResolvers<void>();
    this.exitPromise = promise;
    this.resolveExit = resolve;

    options.child.stdout.on('data', (chunk) => {
      this.handleStdout(chunk);
    });
    options.child.stderr.on('data', (chunk) => {
      this.handleStderr(chunk);
    });
    options.child.stdin.on?.('error', () => {
      this.fail(new RpcClosedError('Codex process stdin closed unexpectedly'));
    });
    options.child.on('exit', (code, signal) => {
      this.handleChildExit(code, signal);
    });
    options.child.on('error', (error) => {
      this.fail(
        new RpcClosedError(`Failed to run Codex process: ${error.message}`),
      );
    });

    if (options.child.exitCode !== null) {
      this.handleChildExit(options.child.exitCode, null);
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Bounded stderr tail, safe to include in diagnostics. */
  stderr(): string {
    const text = this.stderrBuffer.toString('utf8');
    return this.stderrTruncated ? `[truncated] ${text}` : text;
  }

  /** Resolves when the child exits or the connection fails. */
  waitForExit(): Promise<void> {
    return this.exitPromise;
  }

  /** Close stdin so a cooperative server can exit on EOF. */
  endInput(): void {
    try {
      this.child.stdin.end?.();
    } catch {
      // Already closed.
    }
  }

  /** Alias for endInput; does not by itself reject pending requests. */
  closeInput(): void {
    this.endInput();
  }

  async request(
    method: string,
    params?: unknown,
    options: RpcRequestOptions = {},
  ): Promise<unknown> {
    if (this.closed) {
      throw new RpcClosedError(`RPC connection closed before "${method}"`);
    }
    const id = this.nextId++;
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const pending: PendingRequest = { method, resolve, reject, timer: undefined };
    if (timeoutMs > 0) {
      pending.timer = setTimeout(() => {
        if (this.pending.get(id) !== pending) return;
        this.pending.delete(id);
        reject(new RpcTimeoutError(method, timeoutMs));
      }, timeoutMs);
    }
    this.pending.set(id, pending);
    const message: Record<string, unknown> = { method, id };
    if (params !== undefined) message.params = params;
    try {
      this.write(message);
    } catch (error) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      reject(error instanceof Error ? error : new Error('RPC write failed'));
    }
    return promise;
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    const message: Record<string, unknown> = { method };
    if (params !== undefined) message.params = params;
    this.write(message);
  }

  /**
   * Stop accepting messages and reject any pending requests. Does not kill the
   * child; callers own process termination.
   */
  close(reason: Error = new RpcClosedError('RPC connection closed')): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectPending(reason);
    this.resolveExit();
  }

  private write(message: Record<string, unknown>): void {
    if (this.closed) {
      throw new RpcClosedError('RPC connection is closed');
    }
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.fail(
        error instanceof Error
          ? error
          : new RpcClosedError('Failed to write to RPC stdin'),
      );
      throw new RpcClosedError('Failed to write to RPC stdin');
    }
  }

  private handleStdout(chunk: Buffer | string): void {
    if (this.closed) return;
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    this.lineBuffer =
      this.lineBuffer.length === 0
        ? bytes
        : Buffer.concat([this.lineBuffer, bytes]);
    while (!this.closed) {
      const newline = this.lineBuffer.indexOf(0x0a);
      if (newline === -1) {
        if (this.lineBuffer.length > this.maxLineBytes) {
          this.fail(
            new RpcProtocolError(
              `JSON-RPC line exceeded ${this.maxLineBytes} bytes`,
            ),
          );
        }
        return;
      }
      if (newline > this.maxLineBytes) {
        this.fail(
          new RpcProtocolError(
            `JSON-RPC line exceeded ${this.maxLineBytes} bytes`,
          ),
        );
        return;
      }
      const lineBuffer = this.lineBuffer.subarray(0, newline);
      this.lineBuffer = this.lineBuffer.subarray(newline + 1);
      const line = lineBuffer.toString('utf8').replace(/\r$/, '');
      if (line.trim().length === 0) continue;
      this.handleLine(line);
    }
  }

  private handleStderr(chunk: Buffer | string): void {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (bytes.length === 0) return;
    this.stderrBuffer =
      this.stderrBuffer.length === 0
        ? bytes
        : Buffer.concat([this.stderrBuffer, bytes]);
    if (this.stderrBuffer.length > this.maxStderrBytes) {
      this.stderrBuffer = this.stderrBuffer.subarray(
        this.stderrBuffer.length - this.maxStderrBytes,
      );
      this.stderrTruncated = true;
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.fail(new RpcProtocolError('Malformed JSON-RPC message from server'));
      return;
    }
    const message = rpcMessageSchema.safeParse(parsed);
    if (!message.success) {
      this.fail(new RpcProtocolError('Malformed JSON-RPC message from server'));
      return;
    }
    const { id, method, params, result, error: rawError } = message.data;
    if (method !== undefined) {
      if (id === undefined || id === null) {
        this.dispatchNotification(method, params);
      } else {
        void this.dispatchServerRequest(id, method, params);
      }
      return;
    }
    if (id === undefined || id === null) {
      this.fail(new RpcProtocolError('JSON-RPC message has no method or id'));
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (rawError !== undefined && rawError !== null) {
      const parsedError = rpcErrorMessageSchema.safeParse(rawError);
      const error: RpcErrorPayload = parsedError.success ? parsedError.data : {};
      const errorMessage =
        typeof error.message === 'string' && error.message.length > 0
          ? error.message
          : 'JSON-RPC request failed';
      const code = typeof error.code === 'number' ? error.code : -32000;
      pending.reject(new RpcError(errorMessage, code, error.data));
      return;
    }
    pending.resolve(result);
  }

  private dispatchNotification(method: string, params: unknown): void {
    if (!this.onNotification) return;
    try {
      this.onNotification(method, params);
    } catch (error) {
      this.fail(
        error instanceof Error
          ? error
          : new RpcProtocolError('Notification handler failed'),
      );
    }
  }

  private async dispatchServerRequest(
    id: RpcId,
    method: string,
    params: unknown,
  ): Promise<void> {
    if (!this.onRequest) {
      this.writeResponse({
        id,
        error: { code: -32601, message: `Unsupported method: ${method}` },
      });
      return;
    }
    let result: unknown;
    try {
      result = await this.onRequest(method, params);
    } catch (error) {
      if (error instanceof RpcError) {
        this.writeResponse({
          id,
          error: {
            code: error.code,
            message: error.message,
            ...(error.data !== undefined ? { data: error.data } : {}),
          },
        });
      } else {
        this.writeResponse({
          id,
          error: { code: -32603, message: 'Internal error' },
        });
      }
      return;
    }
    this.writeResponse({ id, result });
  }

  private writeResponse(payload: Record<string, unknown>): void {
    if (this.closed) return;
    try {
      this.write(payload);
    } catch {
      // Failure already handled by write().
    }
  }

  private rejectPending(error: Error): void {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectPending(error);
    this.resolveExit();
    this.onExit?.({
      code: this.child.exitCode,
      signal: null,
      stderr: this.stderr(),
      error,
    });
  }

  private handleChildExit(
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (this.closed) {
      this.resolveExit();
      return;
    }
    this.closed = true;
    const stderr = this.stderr();
    const reason =
      signal !== null
        ? `Codex process was terminated by signal ${signal}`
        : `Codex process exited with code ${code ?? 'unknown'}`;
    this.rejectPending(new RpcClosedError(reason));
    this.resolveExit();
    this.onExit?.({ code, signal, stderr });
  }
}
