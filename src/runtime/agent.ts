import { join } from 'node:path';
import { ContextEngine, type ContextInspection } from '../context/engine.js';
import type { CompactionConfig } from '../context/compactor.js';
import {
  isMemoryStore,
  NoopMemoryProvider,
  type MemoryProvider,
  type MemorySource,
  type StoredMemoryEntry,
} from '../context/memory.js';
import type { TokenEstimator } from '../context/tokenizer.js';
import type { LLMProvider } from '../llm/provider.js';
import { SessionLockManager, type SessionBusyPolicy, type SessionLock } from '../session/lock.js';
import type { CompactionRecord, SessionStore, SessionSummaryInfo } from '../session/types.js';
import { DEFAULT_TOOL_TIMEOUT_MS } from '../tools/constants.js';
import { ToolArtifactStore } from '../tools/artifact-store.js';
import { computeToolOutputBudget } from '../tools/output-policy.js';
import { ToolExecutor } from '../tools/executor.js';
import type { IdempotencyStore } from '../tools/idempotency.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { ToolIdempotency } from '../tools/types.js';
import {
  InMemoryTraceSink,
  isTraceReader,
  type TraceReader,
  type TraceSink,
} from '../trace/sinks.js';
import type { TraceSpan } from '../trace/types.js';
import { AgentError } from '../types/errors.js';
import type { AgentEvent } from '../types/events.js';
import type { StoredMessage, TodoItem } from '../types/messages.js';
import { createSessionTodoAccess } from './todo-access.js';
import { executeAgentTurn, makeRuntimeId, type TurnExecutionResult } from './turn-runner.js';

export type { ContextInspection };

export interface AgentRuntimeConfig {
  llmProvider: LLMProvider;
  toolRegistry: ToolRegistry;
  sessionStore: SessionStore;
  sessionLock?: SessionLock;
  idempotencyStore?: IdempotencyStore;
  memoryProvider?: MemoryProvider;
  traceSink?: TraceSink;
  traceReader?: TraceReader;
  tokenizer?: TokenEstimator;
  systemPrompt?: string;
  maxStepsPerTurn?: number;
  busyPolicy?: SessionBusyPolicy;
  /** 默认 `'auto'`：同轮保留 reasoning_content，跨轮剥离。 */
  retainReasoningInTurn?: boolean | 'auto';
  compaction?: Partial<CompactionConfig>;
  dataDir?: string;
  artifactStore?: ToolArtifactStore;
}

export interface RunTurnRequest {
  userId: string;
  sessionId: string;
  input: string;
  traceId?: string;
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
  /** 可选的人机协同钩子，在安全循环边界消费注入指令。 */
  consumeSteering?: () => string[];
}

export type TurnResult = TurnExecutionResult;

export interface SessionStats {
  sessionId: string;
  messageCount: number;
  estimatedTokens: number;
  contextBudgetTokens: number;
  openTodoCount: number;
  doneTodoCount: number;
  hasCompaction: boolean;
}

export interface ToolDescriptor {
  name: string;
  description: string;
  sideEffect: 'read' | 'write';
  idempotency: ToolIdempotency;
  idempotent: boolean;
  timeoutMs: number;
  maxOutputChars: number;
  parameterKeys: string[];
}

/**
 * 4 步 Agent Runtime 的薄门面，统一编排 ContextEngine、ToolExecutor、
 * SessionStore、SessionLock、MemoryStore 与 TraceSink。
 */
export class AgentRuntime {
  private readonly llmProvider: LLMProvider;
  private readonly toolRegistry: ToolRegistry;
  private readonly toolExecutor: ToolExecutor;
  private readonly sessionStore: SessionStore;
  private readonly sessionLock: SessionLock;
  private readonly memoryProvider: MemoryProvider;
  private readonly traceSink: TraceSink;
  private readonly traceReader?: TraceReader;
  private readonly contextEngine: ContextEngine;
  private readonly maxStepsPerTurn: number;
  private readonly artifactStore?: ToolArtifactStore;

  constructor(config: AgentRuntimeConfig) {
    this.llmProvider = config.llmProvider;
    this.toolRegistry = config.toolRegistry.freeze();
    this.sessionStore = config.sessionStore;
    this.sessionLock = config.sessionLock ?? new SessionLockManager(config.busyPolicy ?? 'reject');
    this.memoryProvider = config.memoryProvider ?? new NoopMemoryProvider();
    this.traceSink = config.traceSink ?? new InMemoryTraceSink();
    this.traceReader =
      config.traceReader ?? (isTraceReader(this.traceSink) ? this.traceSink : undefined);
    this.maxStepsPerTurn = config.maxStepsPerTurn ?? 6;

    const retainReasoning =
      config.retainReasoningInTurn === undefined || config.retainReasoningInTurn === 'auto'
        ? true
        : config.retainReasoningInTurn;

    this.contextEngine = new ContextEngine({
      systemPrompt: config.systemPrompt,
      tools: this.toolRegistry.getSchemas(),
      tokenizer: config.tokenizer,
      compaction: config.compaction,
      retainReasoningInTurn: retainReasoning,
    });
    this.artifactStore =
      config.artifactStore ??
      (config.dataDir
        ? new ToolArtifactStore({ rootDir: join(config.dataDir, 'tool-output') })
        : undefined);
    this.toolExecutor = new ToolExecutor(this.toolRegistry, {
      idempotencyStore: config.idempotencyStore,
      getContextBudgetTokens: () => this.contextEngine.getBudget(),
      ...(this.artifactStore ? { artifactStore: this.artifactStore } : {}),
    });
  }

  async runTurn(req: RunTurnRequest): Promise<TurnResult> {
    const traceId = req.traceId ?? makeRuntimeId('tr');
    const turnId = makeRuntimeId('turn');

    return this.sessionLock.run(req.userId, req.sessionId, req.signal, async (signal) =>
      executeAgentTurn(
        {
          llmProvider: this.llmProvider,
          frozenTools: this.toolRegistry.getSchemas(),
          toolExecutor: this.toolExecutor,
          sessionStore: this.sessionStore,
          memoryProvider: this.memoryProvider,
          traceSink: this.traceSink,
          contextEngine: this.contextEngine,
          maxStepsPerTurn: this.maxStepsPerTurn,
          ...(this.artifactStore ? { artifactStore: this.artifactStore } : {}),
        },
        {
          userId: req.userId,
          sessionId: req.sessionId,
          input: req.input,
          traceId,
          turnId,
          signal,
          onEvent: req.onEvent,
          consumeSteering: req.consumeSteering,
        },
      ),
    );
  }

  getMaxStepsPerTurn(): number {
    return this.maxStepsPerTurn;
  }

  abortSession(userId: string, sessionId: string, reason?: string): boolean {
    return this.sessionLock.abort(userId, sessionId, reason);
  }

  isSessionBusy(userId: string, sessionId: string): boolean {
    return this.sessionLock.isBusy(userId, sessionId);
  }

  async listSessions(userId: string): Promise<SessionSummaryInfo[]> {
    return this.sessionStore.listSessions(userId);
  }

  async getTodos(userId: string, sessionId: string): Promise<TodoItem[]> {
    const state = await this.sessionStore.loadState(userId, sessionId);
    return state ? state.todos.map((t) => ({ ...t })) : [];
  }

  async getHistory(userId: string, sessionId: string): Promise<StoredMessage[]> {
    const state = await this.sessionStore.loadState(userId, sessionId);
    return state ? state.messages.map((m) => ({ ...m })) : [];
  }

  async getSessionStats(userId: string, sessionId: string): Promise<SessionStats> {
    const info = await this.inspectContext(userId, sessionId);
    return {
      sessionId,
      messageCount: info.totalMessages,
      estimatedTokens: info.totalEstimatedTokens,
      contextBudgetTokens: info.contextBudgetTokens,
      openTodoCount: info.openTodoCount,
      doneTodoCount: info.doneTodoCount,
      hasCompaction: info.hasCompaction,
    };
  }

  async mutateTodo(
    userId: string,
    sessionId: string,
    op:
      | { action: 'add'; title: string }
      | { action: 'toggle'; id: string }
      | { action: 'remove'; id: string },
  ): Promise<TodoItem[]> {
    return this.sessionLock.run(userId, sessionId, undefined, async () => {
      const state = await this.sessionStore.getOrCreate(userId, sessionId);
      const todoAccess = createSessionTodoAccess(state);

      if (op.action === 'add' && op.title.trim()) {
        todoAccess.access.add(op.title);
      } else if (op.action === 'toggle') {
        todoAccess.access.toggle?.(op.id);
      } else if (op.action === 'remove') {
        todoAccess.access.remove(op.id);
      }

      if (todoAccess.consumeMutated()) {
        await this.sessionStore.append(
          userId,
          sessionId,
          {
            type: 'todo_state',
            turnId: makeRuntimeId('ui'),
            timestamp: new Date().toISOString(),
            items: state.todos.map((t) => ({ ...t })),
            nextSeq: state.nextTodoSeq,
          },
          { expectedVersion: state.version },
        );
      }

      return state.todos.map((t) => ({ ...t }));
    });
  }

  getContextBudget(): number {
    return this.contextEngine.getBudget();
  }

  setContextBudget(tokens: number): void {
    this.contextEngine.setBudget(tokens);
  }

  getToolDescriptors(): ToolDescriptor[] {
    const defs = this.toolRegistry.listDefinitions();
    const schemas = this.toolRegistry.getSchemas();
    return defs.map((def, idx) => {
      const schema = schemas[idx];
      const props = (schema?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties;
      return {
        name: def.name,
        description: def.description,
        sideEffect: def.sideEffect,
        idempotency: def.idempotency,
        idempotent: def.idempotency !== 'non_idempotent',
        timeoutMs: def.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
        maxOutputChars:
          def.maxOutputChars ??
          computeToolOutputBudget({ contextBudgetTokens: this.contextEngine.getBudget() }).maxBytes,
        parameterKeys: props ? Object.keys(props) : [],
      };
    });
  }

  async inspectContext(userId: string, sessionId: string): Promise<ContextInspection> {
    const state = await this.sessionStore.loadState(userId, sessionId);
    return this.contextEngine.inspect(state, sessionId, this.toolRegistry.isFrozen());
  }

  getTraceSpans(sessionId: string, userId?: string): TraceSpan[] {
    return this.traceReader
      ? this.traceReader.getBySession(sessionId, userId ? { userId } : undefined)
      : [];
  }

  async listMemories(userId: string): Promise<StoredMemoryEntry[]> {
    if (!isMemoryStore(this.memoryProvider)) return [];
    return this.memoryProvider.list(userId);
  }

  async addMemory(
    userId: string,
    content: string,
    source: MemorySource = 'manual',
    sessionId?: string,
  ): Promise<StoredMemoryEntry> {
    if (!isMemoryStore(this.memoryProvider)) {
      throw new AgentError('STORAGE_ERROR', 'Configured memory provider is read-only.');
    }
    return this.memoryProvider.remember(userId, content, source, sessionId);
  }

  async removeMemory(userId: string, id: string): Promise<boolean> {
    if (!isMemoryStore(this.memoryProvider)) {
      return false;
    }
    return this.memoryProvider.remove(userId, id);
  }

  async renameSession(userId: string, oldSessionId: string, newSessionId: string): Promise<void> {
    if (oldSessionId === newSessionId) return;
    if (!this.sessionStore.renameSession) {
      throw new AgentError('STORAGE_ERROR', 'Session store does not support renaming.');
    }
    const [firstLock, secondLock] =
      oldSessionId < newSessionId ? [oldSessionId, newSessionId] : [newSessionId, oldSessionId];
    await this.sessionLock.run(userId, firstLock, undefined, async () => {
      await this.sessionLock.run(userId, secondLock, undefined, async () => {
        await this.sessionStore.renameSession!(userId, oldSessionId, newSessionId);
      });
    });
  }

  async deleteSession(userId: string, sessionId: string): Promise<boolean> {
    if (!this.sessionStore.deleteSession) {
      throw new AgentError('STORAGE_ERROR', 'Session store does not support deleting.');
    }
    return this.sessionLock.run(userId, sessionId, undefined, async () =>
      this.sessionStore.deleteSession!(userId, sessionId),
    );
  }

  async compactSessionNow(userId: string, sessionId: string): Promise<CompactionRecord | undefined> {
    return this.sessionLock.run(userId, sessionId, undefined, async (signal) => {
      const state = await this.sessionStore.getOrCreate(userId, sessionId);
      const result = await this.contextEngine.compact({
        state,
        llmProvider: this.llmProvider,
        signal,
        force: true,
      });

      if (result.maskCheckpoint) {
        const expectedVersion = state.version;
        await this.sessionStore.append(
          userId,
          sessionId,
          { type: 'mask_checkpoint', checkpoint: result.maskCheckpoint },
          { expectedVersion },
        );
        state.version = expectedVersion + 1;
      }

      if (result.compaction) {
        await this.sessionStore.append(
          userId,
          sessionId,
          { type: 'compaction', compaction: result.compaction },
          { expectedVersion: state.version },
        );
      }

      return result.compaction;
    });
  }
}
