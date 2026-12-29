/**
 * 单个/多个会话的前端轮次协议闸门（配合后端 SessionLock 与流式事件）。
 *
 * 职责：
 *   1. 每会话单在飞（single-flight）：忙时再次提交只会入队，绝不并发发起第二个请求；
 *   2. 请求身份：每次真正启动分配单调 requestId，旧请求的事件/迟到回包必须被忽略；
 *   3. 公平队列：正常或中止收尾后按 FIFO 从队列头部自动启动下一条；
 *   4. 中止：abort() 立即置 aborted 标志（后续事件不再接受）、触发 AbortSignal 并清空旧队列；
 *   5. steering：consumeSteering() 按 FIFO 一次性取走等待队列注入当前轮次。
 */

export interface StartedTurn {
  kind: 'started';
  requestId: number;
  controller: AbortController;
  prompt: string;
}

export type SubmitResult = StartedTurn | { kind: 'queued'; queueLength: number };

export type FinishResult =
  | { owned: false }
  | {
      owned: true;
      next: { requestId: number; controller: AbortController; prompt: string } | null;
    };

export interface AbortResult {
  aborted: boolean;
  droppedQueue: string[];
}

export interface TurnGateSnapshot {
  nextRequestId: number;
  activeId: number;
  activePrompt: string | null;
  abortedActive: boolean;
  queue: string[];
  started: string[];
  completed: string[];
  abortedPrompts: string[];
  steered: string[];
}

interface Slot {
  active: { requestId: number; prompt: string; controller: AbortController; aborted: boolean } | null;
  queue: string[];
  started: string[];
  completed: string[];
  abortedPrompts: string[];
  steered: string[];
}

function emptySlot(): Slot {
  return { active: null, queue: [], started: [], completed: [], abortedPrompts: [], steered: [] };
}

export interface TurnGateOptions {
  /**
   * 是否累计 started/completed/abortedPrompts/steered 历史（仅供测试 snapshot 与 MBT 回放）。
   * 生产 CLI 设为 false，避免长会话中无界增长。默认 true。
   */
  trackHistory?: boolean;
}

export class TurnGate {
  private nextRequestId = 0;
  private slots = new Map<string, Slot>();
  private readonly trackHistory: boolean;

  constructor(options: TurnGateOptions = {}) {
    this.trackHistory = options.trackHistory ?? true;
  }

  private slot(sessionId: string): Slot {
    let s = this.slots.get(sessionId);
    if (!s) {
      s = emptySlot();
      this.slots.set(sessionId, s);
    }
    return s;
  }

  private start(sessionId: string, prompt: string): StartedTurn {
    const s = this.slot(sessionId);
    const requestId = (this.nextRequestId += 1);
    const controller = new AbortController();
    s.active = { requestId, prompt, controller, aborted: false };
    if (this.trackHistory) s.started.push(prompt);
    return { kind: 'started', requestId, controller, prompt };
  }

  submit(sessionId: string, prompt: string): SubmitResult {
    const s = this.slot(sessionId);
    if (s.active) {
      s.queue.push(prompt);
      return { kind: 'queued', queueLength: s.queue.length };
    }
    return this.start(sessionId, prompt);
  }

  isRunning(sessionId: string): boolean {
    return Boolean(this.slots.get(sessionId)?.active);
  }

  activeRequestId(sessionId: string): number | null {
    return this.slots.get(sessionId)?.active?.requestId ?? null;
  }

  activeSessionIds(): string[] {
    return [...this.slots.entries()]
      .filter(([, slot]) => Boolean(slot.active))
      .map(([sessionId]) => sessionId);
  }

  acceptsEvent(sessionId: string, requestId: number): boolean {
    const active = this.slots.get(sessionId)?.active;
    return Boolean(active && !active.aborted && active.requestId === requestId);
  }

  abort(sessionId: string): AbortResult {
    const s = this.slots.get(sessionId);
    if (!s) return { aborted: false, droppedQueue: [] };
    const droppedQueue = s.queue;
    s.queue = [];
    const active = s.active;
    if (!active || active.aborted) return { aborted: false, droppedQueue };
    active.aborted = true;
    active.controller.abort();
    return { aborted: true, droppedQueue };
  }

  abortAll(): void {
    for (const s of this.slots.values()) {
      if (s.active && !s.active.aborted) {
        s.active.aborted = true;
        s.active.controller.abort();
      }
      s.queue = [];
    }
  }

  finish(sessionId: string, requestId: number, wasAborted: boolean): FinishResult {
    const s = this.slots.get(sessionId);
    const active = s?.active;
    if (!s || !active || active.requestId !== requestId) return { owned: false };
    s.active = null;
    if (this.trackHistory) {
      if (wasAborted) s.abortedPrompts.push(active.prompt);
      else s.completed.push(active.prompt);
    }
    if (s.queue.length > 0) {
      const nextPrompt = s.queue.shift()!;
      const started = this.start(sessionId, nextPrompt);
      return {
        owned: true,
        next: { requestId: started.requestId, controller: started.controller, prompt: nextPrompt },
      };
    }
    return { owned: true, next: null };
  }

  consumeSteering(sessionId: string): string[] {
    const s = this.slots.get(sessionId);
    const active = s?.active;
    if (!s || !active || active.aborted || s.queue.length === 0) return [];
    const taken = s.queue;
    s.queue = [];
    if (this.trackHistory) s.steered.push(...taken);
    return taken;
  }

  queueOf(sessionId: string): string[] {
    return [...(this.slots.get(sessionId)?.queue ?? [])];
  }

  rename(oldId: string, newId: string): void {
    if (oldId === newId) return;
    const s = this.slots.get(oldId);
    if (!s) return;
    this.slots.delete(oldId);
    this.slots.set(newId, s);
  }

  delete(sessionId: string): void {
    const s = this.slots.get(sessionId);
    if (s?.active && !s.active.aborted) {
      s.active.aborted = true;
      s.active.controller.abort();
    }
    this.slots.delete(sessionId);
  }

  snapshot(sessionId: string): TurnGateSnapshot {
    const s = this.slots.get(sessionId);
    return {
      nextRequestId: this.nextRequestId,
      activeId: s?.active?.requestId ?? 0,
      activePrompt: s?.active?.prompt ?? null,
      abortedActive: Boolean(s?.active?.aborted),
      queue: [...(s?.queue ?? [])],
      started: [...(s?.started ?? [])],
      completed: [...(s?.completed ?? [])],
      abortedPrompts: [...(s?.abortedPrompts ?? [])],
      steered: [...(s?.steered ?? [])],
    };
  }
}
