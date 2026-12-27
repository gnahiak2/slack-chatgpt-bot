export type RunQueueErrorCode = 'queue_full' | 'cancelled' | 'draining';

export class RunQueueError extends Error {
  readonly code: RunQueueErrorCode;

  constructor(code: RunQueueErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'RunQueueError';
    this.code = code;
  }
}

export type RunQueueOptions = {
  maxConcurrent: number;
  maxPerUser: number;
  /** Maximum number of waiting entries; running entries do not count. */
  maxQueue: number;
};

export type RunQueueRequest = {
  userId: string;
  /** Runs sharing a thread key are serialized. */
  threadKey: string;
  signal?: AbortSignal;
  /**
   * Called with the 1-based waiting position while queued, and with null once
   * the run starts or is removed (cancelled) from the queue.
   */
  onPosition?: (position: number | null) => void;
};

export type RunQueueStatus = {
  active: number;
  waiting: number;
  draining: boolean;
};

type QueueEntry = {
  seq: number;
  userId: string;
  threadKey: string;
  controller: AbortController;
  sourceSignal: AbortSignal | undefined;
  abortListener: (() => void) | undefined;
  onPosition: ((position: number | null) => void) | undefined;
  lastPosition: number | null;
  started: boolean;
  settled: boolean;
  released: boolean;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  task: (signal: AbortSignal) => Promise<unknown>;
};

function validatePositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
}

export class RunQueue {
  private readonly maxConcurrent: number;
  private readonly maxPerUser: number;
  private readonly maxQueue: number;

  /** Per-user waiting queues, ordered for round-robin fairness between users. */
  private readonly userQueues = new Map<string, QueueEntry[]>();
  private readonly activeByUser = new Map<string, number>();
  private readonly activeByThread = new Map<string, number>();
  private active = 0;
  private waitingCount = 0;
  private seqCounter = 0;
  private scheduling = false;
  private draining = false;
  private drainPromise: Promise<void> | null = null;
  private resolveDrain: (() => void) | null = null;

  constructor(options: RunQueueOptions) {
    validatePositiveInteger(options.maxConcurrent, 'maxConcurrent');
    validatePositiveInteger(options.maxPerUser, 'maxPerUser');
    if (!Number.isInteger(options.maxQueue) || options.maxQueue < 0) {
      throw new RangeError('maxQueue must be a non-negative integer');
    }
    this.maxConcurrent = options.maxConcurrent;
    this.maxPerUser = options.maxPerUser;
    this.maxQueue = options.maxQueue;
  }

  enqueue<T>(
    request: RunQueueRequest,
    task: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (this.draining) {
      return Promise.reject(
        new RunQueueError('draining', 'The service is shutting down; new runs are not accepted'),
      );
    }
    if (request.signal?.aborted) {
      return Promise.reject(
        new RunQueueError('cancelled', 'Run was cancelled before it was queued', {
          cause: request.signal.reason,
        }),
      );
    }

    const canStartImmediately =
      this.waitingCount === 0 && this.canStart(request.userId, request.threadKey);
    if (!canStartImmediately && this.waitingCount >= this.maxQueue) {
      return Promise.reject(
        new RunQueueError('queue_full', 'The run queue is full; please try again shortly'),
      );
    }

    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const entry: QueueEntry = {
      seq: this.seqCounter++,
      userId: request.userId,
      threadKey: request.threadKey,
      controller: new AbortController(),
      sourceSignal: request.signal,
      abortListener: undefined,
      onPosition: request.onPosition,
      lastPosition: null,
      started: false,
      settled: false,
      released: false,
      resolve: resolve as (value: unknown) => void,
      reject,
      task: task as (signal: AbortSignal) => Promise<unknown>,
    };

    if (request.signal) {
      const signal = request.signal;
      entry.abortListener = () => this.handleAbort(entry);
      signal.addEventListener('abort', entry.abortListener, { once: true });
    }

    let queue = this.userQueues.get(request.userId);
    if (!queue) {
      queue = [];
      this.userQueues.set(request.userId, queue);
    }
    queue.push(entry);
    this.waitingCount += 1;
    this.schedule();
    return promise;
  }

  drain(): Promise<void> {
    this.draining = true;
    if (this.active === 0 && this.waitingCount === 0) {
      return Promise.resolve();
    }
    if (!this.drainPromise) {
      const { promise, resolve } = Promise.withResolvers<void>();
      this.drainPromise = promise;
      this.resolveDrain = resolve;
    }
    return this.drainPromise;
  }

  getStatus(): RunQueueStatus {
    return {
      active: this.active,
      waiting: this.waitingCount,
      draining: this.draining,
    };
  }

  private canStart(userId: string, threadKey: string): boolean {
    if (this.active >= this.maxConcurrent) return false;
    if ((this.activeByUser.get(userId) ?? 0) >= this.maxPerUser) return false;
    if ((this.activeByThread.get(threadKey) ?? 0) > 0) return false;
    return true;
  }

  private pickNext(): QueueEntry | null {
    for (const [userId, entries] of this.userQueues) {
      if ((this.activeByUser.get(userId) ?? 0) >= this.maxPerUser) continue;
      for (let index = 0; index < entries.length; index += 1) {
        const candidate = entries[index];
        if (!candidate) continue;
        if ((this.activeByThread.get(candidate.threadKey) ?? 0) > 0) continue;
        entries.splice(index, 1);
        if (entries.length === 0) {
          this.userQueues.delete(userId);
        } else {
          // Move the user to the back so other waiting users get their turn.
          this.userQueues.delete(userId);
          this.userQueues.set(userId, entries);
        }
        return candidate;
      }
    }
    return null;
  }

  private schedule(): void {
    if (this.scheduling) return;
    this.scheduling = true;
    try {
      while (this.active < this.maxConcurrent) {
        const next = this.pickNext();
        if (!next) break;
        this.start(next);
      }
    } finally {
      this.scheduling = false;
    }
    this.updatePositions();
    this.checkDrain();
  }

  private start(entry: QueueEntry): void {
    entry.started = true;
    this.waitingCount -= 1;
    this.active += 1;
    this.activeByUser.set(entry.userId, (this.activeByUser.get(entry.userId) ?? 0) + 1);
    this.activeByThread.set(
      entry.threadKey,
      (this.activeByThread.get(entry.threadKey) ?? 0) + 1,
    );
    this.setPosition(entry, null);

    const task = entry.task;
    const signal = entry.controller.signal;
    void Promise.resolve()
      .then(() => task(signal))
      .then(
        (value) => this.finish(entry, true, value),
        (error: unknown) => this.finish(entry, false, error),
      );
  }

  private finish(entry: QueueEntry, ok: boolean, value: unknown): void {
    if (entry.settled) return;
    entry.settled = true;
    this.cleanupAbortListener(entry);
    if (ok) entry.resolve(value);
    else entry.reject(value);
    this.release(entry);
  }

  private release(entry: QueueEntry): void {
    if (entry.released) return;
    entry.released = true;

    this.active -= 1;
    const userCount = (this.activeByUser.get(entry.userId) ?? 0) - 1;
    if (userCount > 0) this.activeByUser.set(entry.userId, userCount);
    else this.activeByUser.delete(entry.userId);
    const threadCount = (this.activeByThread.get(entry.threadKey) ?? 0) - 1;
    if (threadCount > 0) this.activeByThread.set(entry.threadKey, threadCount);
    else this.activeByThread.delete(entry.threadKey);

    this.schedule();
  }

  private cleanupAbortListener(entry: QueueEntry): void {
    if (entry.sourceSignal && entry.abortListener) {
      entry.sourceSignal.removeEventListener('abort', entry.abortListener);
    }
    entry.abortListener = undefined;
  }

  private handleAbort(entry: QueueEntry): void {
    if (entry.settled) return;
    if (entry.started) {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(entry.sourceSignal?.reason);
      }
      this.cleanupAbortListener(entry);
      return;
    }

    entry.settled = true;
    this.removeWaiting(entry);
    this.cleanupAbortListener(entry);
    this.setPosition(entry, null);
    entry.reject(
      new RunQueueError('cancelled', 'Run was cancelled while waiting in the queue', {
        cause: entry.sourceSignal?.reason,
      }),
    );
    this.updatePositions();
    this.checkDrain();
  }

  private removeWaiting(entry: QueueEntry): void {
    const entries = this.userQueues.get(entry.userId);
    if (!entries) return;
    const index = entries.indexOf(entry);
    if (index === -1) return;
    entries.splice(index, 1);
    this.waitingCount -= 1;
    if (entries.length === 0) this.userQueues.delete(entry.userId);
  }

  private setPosition(entry: QueueEntry, position: number | null): void {
    if (entry.lastPosition === position) return;
    entry.lastPosition = position;
    if (!entry.onPosition) return;
    try {
      entry.onPosition(position);
    } catch {
      // A notice callback must never break queue invariants.
    }
  }

  private updatePositions(): void {
    const entries: QueueEntry[] = [];
    for (const queue of this.userQueues.values()) {
      for (const entry of queue) entries.push(entry);
    }
    entries.sort((a, b) => a.seq - b.seq);
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (entry) this.setPosition(entry, index + 1);
    }
  }

  private checkDrain(): void {
    if (this.active !== 0 || this.waitingCount !== 0) return;
    if (!this.resolveDrain) return;
    const resolve = this.resolveDrain;
    this.resolveDrain = null;
    this.drainPromise = null;
    resolve();
  }
}
