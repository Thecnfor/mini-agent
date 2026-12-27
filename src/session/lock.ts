import { AgentError } from '../types/errors.js';

export type SessionBusyPolicy = 'reject' | 'queue';

/**
 * 可插拔的 (userId, sessionId) 级互斥锁接口。
 * 多节点部署时可替换为 Redis Lua/Redlock 适配器。
 */
export interface SessionLock {
  run<T>(
    userId: string,
    sessionId: string,
    callerSignal: AbortSignal | undefined,
    task: (signal: AbortSignal) => Promise<T>,
  ): Promise<T>;
  abort(userId: string, sessionId: string, reason?: string): boolean;
  isBusy(userId: string, sessionId: string): boolean;
}

interface LockSlot {
  tail: Promise<void>;
  activeCount: number;
  activeController?: AbortController;
}

function keyOf(userId: string, sessionId: string): string {
  return `${userId}\0${sessionId}`;
}

function waitForPreviousOrAbort(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return previous;
  }
  if (signal.aborted) {
    return Promise.reject(new AgentError('ABORTED', 'Turn aborted while waiting in session queue.'));
  }

  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      reject(new AgentError('ABORTED', 'Turn aborted while waiting in session queue.'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    previous.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
    );
  });
}

/**
 * 进程内 (userId, sessionId) 并发闸门。
 * 同一用户的不同会话可并发；同会话重入
 * 默认快速失败返回 SESSION_BUSY，或按 FIFO 排队。
 */
export class SessionLockManager implements SessionLock {
  private readonly slots = new Map<string, LockSlot>();

  constructor(private readonly busyPolicy: SessionBusyPolicy = 'reject') {}

  async run<T>(
    userId: string,
    sessionId: string,
    callerSignal: AbortSignal | undefined,
    task: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (callerSignal?.aborted) {
      throw new AgentError('ABORTED', 'Turn aborted before acquiring session lock.');
    }

    const key = keyOf(userId, sessionId);
    let slot = this.slots.get(key);
    if (!slot) {
      slot = { tail: Promise.resolve(), activeCount: 0 };
      this.slots.set(key, slot);
    }

    if (this.busyPolicy === 'reject' && slot.activeCount > 0) {
      throw new AgentError(
        'SESSION_BUSY',
        `Session "${sessionId}" is currently processing another turn. Retry after completion or abort it first.`,
        { retryable: true, details: { userId, sessionId } },
      );
    }

    const previous = slot.tail;
    slot.activeCount += 1;

    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    slot.tail = previous.then(() => current);

    let acquired = false;
    try {
      await waitForPreviousOrAbort(previous, callerSignal);
      acquired = true;

      const controller = new AbortController();
      slot.activeController = controller;

      const onCallerAbort = () => controller.abort(callerSignal?.reason);
      if (callerSignal) {
        if (callerSignal.aborted) {
          throw new AgentError('ABORTED', 'Turn aborted before execution.');
        }
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      }

      try {
        return await task(controller.signal);
      } finally {
        if (callerSignal) {
          callerSignal.removeEventListener('abort', onCallerAbort);
        }
        if (slot.activeController === controller) {
          slot.activeController = undefined;
        }
      }
    } finally {
      slot.activeCount -= 1;
      if (acquired) {
        release();
      } else {
        // 等前一个任务结束后再释放队列链接，
        // 确保后续等待者不会与当前运行任务重叠。
        void previous.finally(() => release());
      }
      if (slot.activeCount === 0) {
        this.slots.delete(key);
      }
    }
  }

  abort(userId: string, sessionId: string, reason = 'Aborted by caller'): boolean {
    const slot = this.slots.get(keyOf(userId, sessionId));
    if (!slot?.activeController) {
      return false;
    }
    slot.activeController.abort(new Error(reason));
    return true;
  }

  isBusy(userId: string, sessionId: string): boolean {
    return (this.slots.get(keyOf(userId, sessionId))?.activeCount ?? 0) > 0;
  }
}
