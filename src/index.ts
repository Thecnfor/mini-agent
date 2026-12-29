export { AgentError, isAgentError, type AgentErrorCode } from './types/errors.js';
export type { AgentEvent } from './types/events.js';
export type {
  AssistantStoredMessage,
  LLMMessage,
  SerializedToolCall,
  StoredMessage,
  TodoItem,
  ToolCallRequest,
  ToolResultEnvelope,
  ToolStoredMessage,
  UserStoredMessage,
} from './types/messages.js';

export { assertSafeId } from './utils/safe-id.js';

export { AgentDatabase, resolveDbPath } from './storage/sqlite.js';
export { createSqliteStores, type SqliteStoresBundle } from './storage/factory.js';

export {
  PROMPT_CATALOG_VERSION,
  DEFAULT_SYSTEM_PROMPT,
  COMPACTION_SYSTEM_PROMPT,
  computePromptFingerprint,
  buildCompactionPrompt,
  buildSynthesisPrompt,
  wrapUntrustedToolOutput,
  type CompactionPromptInput,
} from './prompts/catalog.js';

export type {
  LLMGenerateRequest,
  LLMGenerateResponse,
  LLMProvider,
  LLMStreamDelta,
  LLMToolChoice,
  LLMToolDefinition,
  LLMUsage,
} from './llm/provider.js';
export { parseAssistantOutput, ThinkTagStreamSplitter, type ParsedAssistantOutput } from './llm/parser.js';
export { OpenAICompatibleProvider, type OpenAIProviderConfig } from './llm/openai-provider.js';
export {
  addCacheUsage,
  cacheHitPct,
  cacheHitPctOfUsage,
  cacheMissTokens,
  EMPTY_CACHE_USAGE_TOTALS,
  type CacheUsageTotals,
} from './llm/cache-metrics.js';
export {
  getSearchBackendLabel,
  isDeepSeekConfig,
  isReasoningModel,
  type ProviderDetectionInput,
} from './llm/provider-detection.js';

export {
  DEFAULT_IDEMPOTENCY_TTL_MS,
  DEFAULT_TOOL_MAX_AUTO_RETRIES,
  DEFAULT_TOOL_MAX_OUTPUT_CHARS,
  DEFAULT_TOOL_TIMEOUT_MS,
} from './tools/constants.js';
export { ToolError, isToolError, type ToolErrorCode, type ToolErrorOptions } from './tools/errors.js';
export {
  InMemoryIdempotencyStore,
  SqliteIdempotencyStore,
  type ClaimResult,
  type IdempotencyRecord,
  type IdempotencyStore,
  type InMemoryIdempotencyStoreOptions,
} from './tools/idempotency.js';
export { ToolRegistry } from './tools/registry.js';
export { ToolArtifactStore, isToolArtifactId, type StoredToolArtifact, type ToolArtifactStoreOptions } from './tools/artifact-store.js';
export { readToolOutputTool, readToolOutputInputSchema } from './tools/read-tool-output.js';
export { createCodeModeTool, codeModeInputSchema, type CodeModeToolOptions } from './tools/code-mode.js';
export { computeToolOutputBudget, fitToolOutput, type ToolOutputBudget } from './tools/output-policy.js';
export { getToolResultMeta, type ToolResultMeta, type ToolResultMetrics } from './tools/protocol.js';
export { ToolExecutor, type ExecutedToolCall, type ToolExecutorOptions } from './tools/executor.js';
export type {
  SessionTodoAccess,
  ToolCallClassification,
  ToolContext,
  ToolDefinition,
  ToolExecutionOutput,
  ToolIdempotency,
  ToolSideEffect,
} from './tools/types.js';
export { calculatorTool, calculatorInputSchema } from './tools/calculator.js';
export {
  createSearchTool,
  searchTool,
  searchInputSchema,
  type SearchToolConfig,
  type WebSearchResultItem,
} from './tools/search.js';
export {
  createWeatherTool,
  weatherTool,
  weatherInputSchema,
  type WeatherToolConfig,
} from './tools/weather.js';
export { todoTool, todoInputSchema } from './tools/todo.js';
export { createMemoryTool, memoryInputSchema } from './tools/memory.js';
export { createReadDocsTool, readDocsInputSchema, type ReadDocsToolConfig } from './tools/read-docs.js';

export { InMemorySessionStore } from './session/memory-store.js';
export { SqliteSessionStore } from './session/sqlite-store.js';
export { SessionLockManager, type SessionBusyPolicy, type SessionLock } from './session/lock.js';
export type {
  AppendOptions,
  CompactionRecord,
  MaskCheckpointRecord,
  SessionRecord,
  SessionState,
  SessionStore,
  SessionSummaryInfo,
} from './session/types.js';

export { GptTokenEstimator, type TokenEstimator } from './context/tokenizer.js';
export {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  fetchAvailableModels,
  probeGatewayContextWindow,
  resolveModelContextWindowSync,
  type ContextWindowSource,
  type DetectedModelInfo,
  type ResolvedContextWindow,
} from './context/model-limits.js';
export {
  InMemoryMemoryStore,
  NoopMemoryProvider,
  formatRecalledMemory,
  isMemoryStore,
  tokenizeMixed,
  type MemoryProvider,
  type MemoryRecallRequest,
  type MemorySnippet,
  type MemorySource,
  type MemoryStore,
  type StoredMemoryEntry,
} from './context/memory.js';
export { SqliteMemoryStore } from './context/sqlite-memory.js';
export {
  DEFAULT_COMPACTION_CONFIG,
  buildRuleFallbackSummary,
  compactIfNeeded,
  computeEffectiveWaterMarks,
  groupIntoAtomicTurns,
  maskOldObservations,
  sliceAfterCompaction,
  type CompactionConfig,
  type CompactionResult,
  type EffectiveWaterMarks,
} from './context/compactor.js';
export {
  buildContextMessages,
  formatMaskedToolOutput,
  sanitizeToolCallPairs,
  storedToWireMessage,
  type BuildContextInput,
} from './context/builder.js';
export {
  ContextEngine,
  type BuiltContext,
  type ContextEngineConfig,
  type ContextInspection,
} from './context/engine.js';

export type { TraceSpan } from './trace/types.js';
export {
  CompositeTraceSink,
  ConsoleTraceSink,
  InMemoryTraceSink,
  isTraceReader,
  type InMemoryTraceSinkOptions,
  type TraceQueryOptions,
  type TraceReader,
  type TraceSink,
} from './trace/sinks.js';
export { SqliteTraceStore } from './trace/sqlite-store.js';

export { ToolLoopCircuitBreaker, type BreakerDecision } from './runtime/circuit-breaker.js';
export {
  AgentRuntime,
  type AgentRuntimeConfig,
  type RunTurnRequest,
  type SessionStats,
  type ToolDescriptor,
  type TurnResult,
} from './runtime/agent.js';
