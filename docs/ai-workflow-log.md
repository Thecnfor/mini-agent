# AI 协作与工程演进记录

本文记录 `mini-agent` 在纯软件 Agent Harness 架构设计与重构过程中的关键决策、被否掉的方案，以及实际定位并修复的缺陷。

## 1. 关键架构决策

| 阶段 | 初稿 / 候选方案 | 最终采纳方案 | 决策原因 |
| :--- | :--- | :--- | :--- |
| 实现语言 | Python 3.11+ | TypeScript (Node 22.5+) | 本人对 TS 生态最熟，核心 Runtime 与 CLI 类型共享更直接，零原生编译依赖 |
| 底层依赖 | 手写 HTTP / Schema / Token | `openai` SDK 只作 thin transport + `zod` v4 + `mathjs` + `gpt-tokenizer` | 只禁止 Agent 框架，不重复造通用基础库轮子；把代码密度集中在 Runtime、ContextEngine、PromptCatalog、ACI 与 Session |
| 架构范围 | 混入硬件网关设计文档 | 纯软件 Agent Harness，删除 Q7 硬件文档与全部相关引用 | 仓库聚焦 Agent 核心工程质量，避免无关主题分散评审注意力 |
| 提示词管理 | 分散在 `builder` / `compactor` / `agent` 三处字符串 | 集中到版本化 `src/prompts/catalog.ts`（英文结构化 XML，按用户语言回复） | 降低提示词漂移，方便指纹追踪（`promptFingerprint`）与回归测试 |
| 工具校验 | `z.discriminatedUnion` 或 `execute` 内 `throw Error` | `z.object(...).superRefine(...)` + 类型化 `ToolError` | 保持顶层 JSON Schema 为 `type: 'object'` 兼容所有 OpenAI 兼容网关，同时让缺参在 `safeParse` 阶段即返回可重试 `INVALID_ARGUMENTS` |
| 批处理调度 | 所有 `read` 提前到 `write` 前并发 | 屏障分段因果调度（连续读并发，写作为屏障串行） | 避免 `[todo.add, todo.list]` 同批调用时读先于写执行而看到旧状态 |
| 幂等与重试 | 只有 `idempotent` 布尔字段，超时统一可重试 | 三级分类（`natural / keyed / non_idempotent`）+ `IdempotencyStore` + `AMBIGUOUS_OUTCOME` 保护 | 防止非幂等写工具超时后盲目重试产生重复副作用，并在重启后通过 SQLite 幂等台账保留 TTL 内幂等键 |
| KV Cache 策略 | 每轮滑动 `maskOldObservations` + 每轮强制 `recall` + 收尾传 `tools: []` | Append-Only 前缀 + 两阶段检查点压缩（Phase A 掩码 / Phase B 结构化 XML 摘要）+ 首轮持久化记忆 + 收尾 `toolChoice: 'none'` | 消除 Normal Turn 的三处隐性前缀击穿，并同时读取 OpenAI 与 DeepSeek 的缓存命中计数 |
| 限流器 | 内置单机滑动窗口限流器 | 不纳入本仓库 | 当前 CLI 形态不需要多余的限流中间件，避免过度设计 |

## 2. 本轮审计定位并修复的真实缺陷

1. **三处 Prefix KV Cache 隐性击穿**：
   - `maskOldObservations` 按滑动窗口在请求期改写旧工具输出；改为仅掩码已落盘的 `mask_checkpoint` ID 集合。
   - `recalledMemories` 临时拼到 `lastUserIndex`，轮中 steering 或进入下一轮会改写旧 `user` 文本；改为仅首轮冷启动召回并持久化在首轮 `UserStoredMessage.memoryAttachments`，后续由 Agent 主动调用 `memory` 工具。
   - 熔断/最大步数收尾改传 `tools: []`；改为保留冻结 `tools` 并传 `toolChoice: 'none'`（兼容 400 自动记忆化降级）。
2. **`AgentRuntime.getToolDescriptors()` 默认值漂移**：此前硬编码 `10_000ms / 4_000` 字，与 `ToolExecutor` 真实默认值 `5_000ms / 2_000` 字不一致；已抽取 `src/tools/constants.ts` 统一引用。
3. **`renameSession` / `deleteSession` TOCTOU 竞态**：此前只检查 `isBusy()` 未加锁；现已纳入 `this.sessionLock.run(...)`。
4. **`secret-store.ts` 解密失败静默清空风险**：`upsertEncryptedProfile` 此前 `catch { existing = null }`，遇到损坏文件时会覆盖全部历史配置；现改为仅在文件不存在时视为空，已有文件解密失败直接抛错。
5. **CLI 切换模型/配置破锁问题**：此前新建 `AgentBundle`（新 `SessionLockManager`）未中止旧轮次，可能并发写同一个 JSONL 会话文件；已在 `useAgentController` 增加 `swapBundle` 先全量 abort 再切换。
6. **DeepSeek 缓存计数与推理链缺失**：`OpenAICompatibleProvider` 补充读取顶层 `prompt_cache_hit_tokens` 与兼容字段 `reasoning`，并将 `stream_options` / `tool_choice` 的 400 降级记忆化；`AgentRuntime` 默认启用 `retainReasoningInTurn: 'auto'`。
7. **工具超时错误码借用**：`runWithTimeout` 此前抛出 `LLM_TIMEOUT` 再映射成 `TOOL_TIMEOUT`；已在 `AgentErrorCode` 中补充 `TOOL_TIMEOUT` 与 `CONCURRENCY_CONFLICT`。
8. **`hydrateSessionHistory` 状态失真**：未匹配到工具结果的 `tool_call` 此前标记为 `ok`；已改为 `error` + `INTERRUPTED`。
9. **共享工具依赖倒置**：`assertSafeId` 从会话存储实现抽到 `src/utils/safe-id.ts`；`isDeepSeekConfig` / `getSearchBackendLabel` 从 `src/tools/search.ts` 抽到 `src/llm/provider-detection.ts`；`MemorySource` / `StoredMemoryEntry` 提升到 `src/context/memory.ts`。
10. **巨石文件拆分**：`src/runtime/agent.ts`（1,070 行 → ~330 行）拆出 `turn-runner.ts`、`circuit-breaker.ts`、`todo-access.ts`；`src/cli/App.tsx`（1,424 行 → ~450 行）拆出 `useAgentController.ts` 与 `useSlashCommands.ts`。

## 3. 测试覆盖

当前离线测试共 15 个套件（67 passed / 1 skipped），重点覆盖：

- `tests/openai-provider.test.ts`：覆盖 SSE 分片工具调用重组、DeepSeek `prompt_cache_hit_tokens`、OpenAI `cached_tokens`、`stream_options` 与 `tool_choice: 'none'` 记忆化降级、429/5xx 可重试错误映射。
- `tests/idempotency-and-aci.test.ts`：覆盖屏障分段因果调度（`[todo.add, todo.list]`）、`natural` 瞬态重试、`non_idempotent` 超时返回 `AMBIGUOUS_OUTCOME` 零重试、`SqliteIdempotencyStore` 跨实例去重回放、`<untrusted_tool_output>` 隔离与头尾截断。
- `tests/new-tools.test.ts`：覆盖 `memory` 工具 CRUD / 用户隔离 / 密钥拦截，以及 `read_docs` 工具分页读取、检索、路径穿越、软链逃逸与 `.env` 拦截。
- `tests/session-cas-and-trace.test.ts`：覆盖内存与双 SQLite 句柄的乐观锁 `expectedVersion`（`CONCURRENCY_CONFLICT`）、`InMemoryTraceSink` 环形上限、`SqliteTraceStore` 重启回放、`CompositeTraceSink` 异常隔离与 `AgentRuntime` 统一门面接口。

## 4. 基准驱动的第二次收敛（`node:sqlite` + 现成库）

1. **用 `node:sqlite` WAL + FTS5 替代全量 JSONL 存储**：
   - 首轮 100 轮耐力基准显示，JSONL 每次带 `expectedVersion` 的 `append` 全量重放文件，T1–10 平均 `1.53ms` 退化到 T91–100 平均 `4.69ms`。
   - 切换为 Node 原生 `node:sqlite`（`AgentDatabase` + `SqliteSessionStore` / `SqliteMemoryStore` / `SqliteIdempotencyStore` / `SqliteTraceStore`），单库 `data/mini-agent.db` 消除 $O(N^2)$ CAS 写放大、实现真跨进程 ACID/WAL 与 $O(\log N)$ 索引会话列表，同时用 FTS5 `bm25()` 触发器同步取代 `minisearch`。
2. **用成熟库取代手写基础设施**：
   - 引入 `lru-cache`（`InMemoryIdempotencyStore` bounded TTL）、`p-timeout`（配合 `AbortSignal.any`）与 `p-retry`（有界抖动瞬态重试），删除手写 `sleepAbortable`、`runWithTimeout` 与 TTL sweep 循环。
3. **动态预算水位线防抖（`computeEffectiveWaterMarks`）**：
   - 首轮 A3 紧凑预算基准（`budget=2400`）因固定前缀（~2,048 tokens）已占 85%，导致 `lowWaterMark` 永远不可达而每轮重复压缩。
   - 改为按 `dynamicBudget = budget - fixedTokens` 计算有效高低水位，补充 Phase A 提前收口条件与 Phase B 无缩减防抖（`tokensAfter >= tokensAfterMask` 时跳过），并在 `InspectorDeck` 显示 `预算偏紧` 提示。

## 5. AI 协作工作流与关键 Prompt / 纠偏记录

在开发与迭代 `mini-agent` 时，我没有把需求整段甩给 AI 生成后直接合入，而是采用 **“约束先行 → 不变量审计 → 压测证伪 → 人工纠偏收敛”** 的协作闭环。下面记录 4 组关键的 Prompt 策略与真实纠偏案例：

| 场景 | 关键 Prompt 约束 / 问法 | AI 初版产出问题 / 盲区 | 人工纠偏与验证结果 |
| :--- | :--- | :--- | :--- |
| **1. 核心 Runtime 边界设计** | “从零实现 TypeScript Agent Harness，禁止任何 Agent 框架；`openai` SDK 只作 thin transport；列出哪些信息放 system、哪些放 user 尾部、哪些跨轮剥离。” | 初版倾向把时间戳、实时待办和召回记忆直接拼进 system prompt，并每轮原地 mask 旧工具输出。 | 按 Prefix KV Cache 不变量拆出三处隐性击穿，冻结 `PromptCatalog` 与排序工具 Schema，改为检查点压缩 + 首轮持久化记忆；真实 100 轮缓存命中率稳定在 **97.97%**。 |
| **2. ACI 工具与幂等安全** | “以并发批处理和网络超时为假设审查 `ToolExecutor`：当 `[todo.add, todo.list]` 同批调用、或写工具超时时会出现什么副作用？” | 初版把所有 `read` 提前到 `write` 前并发，导致同批读到旧状态；写工具仅用一个 `idempotent` 布尔值，超时后仍标为可重试。 | 改为屏障分段因果调度 + 三级幂等分类（`natural / keyed / non_idempotent`）+ `IdempotencyStore` 锁保护 + `AMBIGUOUS_OUTCOME (retryable: false)`。 |
| **3. 存储层压测驱动重构** | “基于真实 100 轮串行压测耗时曲线定位瓶颈，给出零原生编译依赖的替代方案与验证标准。” | 早期 JSONL 存储每次带 `expectedVersion` 的 `append` 全量重放文件，T1–10 平均 `1.53ms` 退化到 T91–100 平均 `4.69ms`（$O(N^2)$ 写放大）。 | 切换为 Node 原生 `node:sqlite` WAL + 原子 `UPDATE ... WHERE version=?` CAS + FTS5 `bm25()` 触发器同步，并引入 `lru-cache` / `p-timeout` / `p-retry` 取代手写基建。 |
| **4. 面试级深审与误绿测试排查** | “逐行对照笔试要求审查 `src/` 和 `tests/`：重点找崩溃恢复边界、多用户串数据风险、错误码自相矛盾和‘碰巧通过’的误绿测试。” | 挖掘出压缩锚点 `syn_*` 失效、Trace 查询漏 `user_id`、`keyed` 写超时状态矛盾、`runtime-loop.test.ts` 误绿单测等 6 项隐蔽问题。 | 全部最小范围修复并补齐专项回归测试（62 → **67 passed**），复跑 `bench:live` 与 1,000 轮规模压测全绿确认。 |

## 6. 第三轮深度审计与压测复验（2026-12-27）

本轮修复的 6 项真实代码问题：

1. **压缩锚点跳过合成消息 `syn_*`**：`src/context/compactor.ts` 此前在 `sanitizeToolCallPairs()` 后取 `lastDroppedTurn` 最后一条消息作为 `upToMessageId`；若旧轮崩溃留下未闭合工具调用，会把内存态 `syn_*` ID 落盘，导致后续 `sliceAfterCompaction` 失配（`findIndex === -1`）而让压缩永久失效。现改为倒序跳过 `syn_*` 取真实持久化消息 ID，并按真实持久化消息计 `compactedCount`。
2. **Trace 查询多用户隔离（Schema v2）**：`src/trace/sinks.ts` / `sqlite-store.ts` / `agent.ts` / `useAgentController.ts` 扩展向后兼容的 `{ userId?, limit? }` 查询选项，避免 `user-a` 和 `user-b` 同用 `window-1` 时串数据；`src/storage/sqlite.ts` 升级 `SCHEMA_VERSION = 2` 并新增复合索引 `idx_trace_spans_user_session`，同时把 `SqliteTraceStore` 的 `limit` 上限放宽至 `100_000` 以完整支撑压测统计。
3. **`keyed` 写工具超时保守语义**：`src/tools/executor.ts` 对 `sideEffect === 'write' && idempotency === 'keyed'` 仅在明确未提交的 `UPSTREAM_TRANSIENT` 时自动重试；遇 `TOOL_TIMEOUT` 不盲目重试，保留 `in_progress` 锁并返回 `AMBIGUOUS_OUTCOME (retryable: false)`，防止模型误解 `retryable: true` 后换新键导致重复写入。
4. **修正误绿单元测试**：`tests/runtime-loop.test.ts` 中熔断收尾异常测试原判断 `req.tools.length === 0`，在保留冻结 `tools` + `toolChoice: 'none'` 后永不命中；现改为判断 `req.toolChoice === 'none'` 并断言 `synthAttempted === true`。
5. **`renameSession` 规范锁序防死锁**：`src/runtime/agent.ts` 对 `oldSessionId` / `newSessionId` 按字典序先后加锁，消除 `busyPolicy: 'queue'` 下并发互换重命名的死锁窗口。
6. **`prefixHash` 锚点稳定化**：`src/context/engine.ts` 不再对前 3 条动态消息整体哈希，而是锚定在 `staticPrefixHash + latestCompaction + maskedMessageIds + 首条 user 消息`，确保无压缩时从 Turn 1 到 Turn N 保持恒定。

## 7. 基准测试与文档

- 基准全部放在 `tests/bench/`，由 `vitest.bench.config.ts` 单独运行，普通 `pnpm test` 不执行。
- 覆盖三类：真实 API 串行百轮、真实 API 10 会话并发、确定性 10,000 轮 / 500k 上下文压力。
- 最新实测数据与运行命令见 [benchmarks.md](benchmarks.md)。
