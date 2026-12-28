# 不变量与场景注册表（Invariant Registry）

本表是形式化测试不变量/场景的**唯一真源**。ID 格式 `<DOMAIN>-<SHORT>`；L1 模型谓词为
`spec/quint/*.qnt` 中的 `inv_*` 与 `run *Test` 名称；L0 测试标题包含 `SHORT` ID。
`pnpm formal:registry` 会机械校验本表 ↔ spec ↔ vitest 标题的双向一致性。

| ID | 语义 | 谓词名（Quint） | 模型文件 | vitest 用例 | 实现断言点 |
|---|---|---|---|---|---|
| CAS-I1 | 日志 append-only：已存消息无丢失、无重复、无乱序 | `inv_I1`, `appendTest` | `spec/quint/session_cas.qnt` | `tests/formal/session-cas.model.test.ts`, `tests/refinement/session_cas.mbt.test.ts` | `src/session/memory-store.ts` / `src/session/sqlite-store.ts` 的 `append` 与 `loadState().messages` |
| CAS-I2 | 版本记账：每次成功追加 version 恰好 +1，与日志长度同步 | `inv_I2`, `appendTest` | `spec/quint/session_cas.qnt` | `tests/formal/session-cas.model.test.ts`, `tests/refinement/session_cas.mbt.test.ts` | `loadState().version` 与 `messages.length` 关系 |
| CAS-I3 | 过期 expectedVersion 必须被拒绝（CONCURRENCY_CONFLICT）且无副作用，随后刷新本地缓存 | `staleRejectedTest` | `spec/quint/session_cas.qnt` | `tests/formal/session-cas.model.test.ts`, `tests/refinement/session_cas.mbt.test.ts` | `append(..., { expectedVersion })` 的 `AgentError('CONCURRENCY_CONFLICT')` 分支 |
| CAS-I4 | 版本单调不减 | `noCasInvalidatesTest` | `spec/quint/session_cas.qnt` | `tests/formal/session-cas.model.test.ts`, `tests/refinement/session_cas.mbt.test.ts` | `append` 成功路径的版本递增（模型按构造保持） |
| CAS-I5 | 无 CAS 追加（last-writer-wins）让其他 handle 缓存失效，但不破坏 I1/I2；任何 handle 的缓存版本不超前于存储 | `inv_I5`, `noCasInvalidatesTest` | `spec/quint/session_cas.qnt` | `tests/formal/session-cas.model.test.ts`, `tests/refinement/session_cas.mbt.test.ts` | `append` 无 `expectedVersion` 分支与 `reload`/`append` 冲突分支 |
| LOCK-L1 | 互斥与良构：同一 (userId, sessionId) 任意时刻至多一个持有者；queue 无重复且不含 holder | `inv_L1`, `fifoOrderTest` | `spec/quint/session_lock.qnt` | `tests/formal/session-lock.model.test.ts`, `tests/refinement/session_lock.mbt.test.ts` | `src/session/lock.ts` 的 `run` 临界区与 `isBusy` |
| LOCK-L2 | queue 策略 FIFO：完成顺序 == 请求顺序；queue 恰为尚未终态且非当前 holder 的请求 | `inv_L2_completed_order`, `inv_L2_queue_shape`, `fifoOrderTest` | `spec/quint/session_lock.qnt` | `tests/formal/session-lock.model.test.ts`, `tests/refinement/session_lock.mbt.test.ts` | `SessionLockManager` 的 `slot.tail` 链与 `activeCount` |
| LOCK-L3 | reject 策略快速失败：忙时并发请求立即 SESSION_BUSY(retryable)，不排队且不执行任务 | `inv_L3`, `rejectBusyTest` | `spec/quint/session_lock.qnt` | `tests/formal/session-lock.model.test.ts`, `tests/refinement/session_lock.mbt.test.ts` | `run` 中 `busyPolicy === 'reject' && slot.activeCount > 0` 抛错分支 |
| LOCK-L4 | 多会话隔离：不同 (userId, sessionId) 互不阻塞（单键模型不覆盖，L0 属性测试覆盖） | — | —（L0：单键模型不建模多会话） | `tests/formal/session-lock.model.test.ts` | `keyOf(userId, sessionId)` 的槽位隔离 |
| LOCK-L5 | 收尾：所有请求 settle 后 `isBusy == false`、队列为空且可重新获取锁 | `inv_L5`, `fifoOrderTest`, `rejectBusyTest` | `spec/quint/session_lock.qnt` | `tests/formal/session-lock.model.test.ts`, `tests/refinement/session_lock.mbt.test.ts` | `run` 的 `finally` 中 `activeCount` 递减与 `slots.delete` |
| LOCK-L6 | 中止语义：排队中止 -> ABORTED 并移出队列；运行中止 -> 释放锁并按 FIFO 交接；终态两两互斥 | `inv_L6_terminal_disjoint`, `abortQueuedTest`, `abortRunningTest`, `abortRunningRejectTest` | `spec/quint/session_lock.qnt` | `tests/formal/session-lock.model.test.ts`, `tests/refinement/session_lock.mbt.test.ts` | `waitForPreviousOrAbort`、`abort()` 的 `activeController.abort` |
| EXEC-A1 | 屏障因果：随机读写混合批次结果 == 严格顺序执行参考模型 | — | —（L0：调度顺序性质，纯 DB 行为） | `tests/formal/aci-executor.model.test.ts` | `src/tools/executor.ts` `executeBatch` 的 read 并发 / write 屏障 |
| EXEC-A2 | 结果保序：返回数组下标与输入 toolCalls 一一对应 | — | —（L0） | `tests/formal/aci-executor.model.test.ts` | `executeBatch` 的 `results[item.index]` 写入 |
| EXEC-A3 | 幂等状态机：claim/complete/release/get 与参考状态机一致，keyOutput 指针与最近成功执行一致 | `inv_key_output_pointer` | `spec/quint/tool_executor.qnt` | `tests/formal/aci-executor.model.test.ts`, `tests/refinement/tool_executor.mbt.test.ts` | `src/tools/idempotency.ts` 的 `claim/complete/release/get`（内存与 SQLite） |
| EXEC-A4 | keyed 写/读语义：成功只执行一次并回放；keyed 写超时保留锁并返回 AMBIGUOUS_OUTCOME；keyed 读超时释放键；非歧义错误释放键；歧义错误保留锁 | `inv_key_locked_no_success`, `inv_key_replay_output`, `keyedWriteReplayTest`, `keyedWriteTimeoutLocksTest`, `keyedReadTimeoutTest`, `keyedErrorReleasesTest`, `keyedAmbiguousErrorTest` | `spec/quint/tool_executor.qnt` | `tests/formal/aci-executor.model.test.ts`, `tests/refinement/tool_executor.mbt.test.ts` | `ToolExecutor.invokePrepared` 的 keyed claim/complete/release 分支 |
| EXEC-A5 | non_idempotent：永不自动重试、不使用幂等键、永不回放；超时返回 AMBIGUOUS_OUTCOME | `inv_key_nonidem_isolated`, `nonIdemTimeoutTest` | `spec/quint/tool_executor.qnt` | `tests/formal/aci-executor.model.test.ts`, `tests/refinement/tool_executor.mbt.test.ts` | `maxRetries = 0`、`isKeyed = false` 与超时分支 |
| EXEC-A6 | 前置校验：未知工具 / JSON 解析失败 / Schema 不符不执行工具且作为因果屏障 | — | —（L0） | `tests/formal/aci-executor.model.test.ts` | `prepareCall` 与 `executeBatch` 的 immediateError 分支 |
| EXEC-A7 | 不可信输出：始终被 `<untrusted_tool_output>` 包裹，工具名被净化 | — | —（L0） | `tests/formal/aci-executor.model.test.ts` | `formatSuccessOutput` 与 `wrapUntrustedToolOutput` |
| EXEC-A8 | 截断契约：输出文本（含提示串与不可信包裹）永不超过 maxOutputChars | — | —（L0） | `tests/formal/aci-executor.model.test.ts` | `truncateText` 与 `formatSuccessOutput` 预算计算 |
| CTX-C1 | 配对：线上上下文中 assistant(tool_calls) 与 tool 响应严格成对 | — | —（L0：纯函数/结构不变量） | `tests/formal/context-compaction.invariants.test.ts` | `src/context/compaction.ts` / 上下文装配逻辑 |
| CTX-C2 | 结构：system 恒在 index 0；有压缩时 index 1/2 为摘要 user/assistant 对 | — | —（L0） | `tests/formal/context-compaction.invariants.test.ts` | `sliceAfterCompaction` 与检查点应用 |
| CTX-C3 | 原子性：压缩锚点存在于原始消息、非合成消息；保留区从 user 消息开始 | — | —（L0） | `tests/formal/context-compaction.invariants.test.ts` | 压缩锚点选择逻辑 |
| CTX-C4 | 单调缩小：非强制压缩若产出记录，则 tokensAfter < tokensBefore | — | —（L0） | `tests/formal/context-compaction.invariants.test.ts` | `compactIfNeeded` 防抖守卫 |
| CTX-C5 | 掩码：只增长不重复；掩码后内容变短且保留 toolCallId；只掩码超阈值工具输出 | — | —（L0） | `tests/formal/context-compaction.invariants.test.ts` | 掩码检查点生成逻辑 |
| CTX-C6 | 待办保全：所有未完成待办 id 一定出现在摘要中（rule 与 llm 两种模式） | — | —（L0） | `tests/formal/context-compaction.invariants.test.ts` | 摘要构建的 todo 保全校验 |
| CTX-C7 | 修复幂等：sanitizeToolCallPairs 幂等且能修复丢响应/孤立 tool | — | —（L0） | `tests/formal/context-compaction.invariants.test.ts` | `sanitizeToolCallPairs` |
| CTX-C8 | 前缀哈希：仅随 system/tools/压缩/掩码/首条 user 变化，尾部追加不变 | — | —（L0） | `tests/formal/context-compaction.invariants.test.ts` | `prefixHash` |
| CTX-C9 | 无抖动：同一状态连续压缩不会产出相同锚点，第二次仍严格缩小 | — | —（L0） | `tests/formal/context-compaction.invariants.test.ts` | 连续压缩路径 |
| MEM-M1 | 隔离：list/recall 严格按 userId 隔离，跨用户删除无效 | — | —（L0：存储层不变量） | `tests/formal/memory-and-defects.test.ts` | `src/context/memory.ts` / `src/context/sqlite-memory.ts` |
| MEM-M2 | 去重：同内容（大小写/空白差异）只保留一条 | — | —（L0） | `tests/formal/memory-and-defects.test.ts` | 记忆写入去重逻辑 |
| MEM-M3 | 评分：召回分数 = 查询 token 覆盖率，弱命中低于 0.45 门限被过滤 | — | —（L0） | `tests/formal/memory-and-defects.test.ts` | 召回打分与阈值 |
| MEM-M4 | 并列排序：时间戳相同时两种实现排序方向不同（特征化） | — | —（L0） | `tests/formal/memory-and-defects.test.ts` | `list()` 排序 |
| MEM-M5 | 校验分歧：InMemory 不校验 userId 安全性，SQLite 拒绝（特征化） | — | —（L0） | `tests/formal/memory-and-defects.test.ts` | `assertSafeId` 在两种存储的调用差异 |
| MEM-M6 | 密钥防护：memory 工具拒绝疑似密钥内容且不落库 | — | —（L0） | `tests/formal/memory-and-defects.test.ts` | `src/tools/memory.ts` 的密钥检测 |
| MEM-D1 | 缺陷回归：memory save -> remove -> save 相同内容会重新写入（不被幂等缓存重放） | — | —（L0） | `tests/formal/memory-and-defects.test.ts` | `src/tools/memory.ts` 的 classifyCall 修复 |
| MEM-D2 | 缺陷回归：熔断触发时上报独立的 circuit_breaker turn 状态 | — | —（L0） | `tests/formal/memory-and-defects.test.ts` | `src/runtime/turn-runner.ts` 与事件类型 |
| MEM-D3 | 缺陷回归：renameSession 迁移 memories.session_id | — | —（L0） | `tests/formal/memory-and-defects.test.ts` | `src/session/sqlite-store.ts` 事务迁移 |
| MEM-D4 | 缺陷回归：截断后的工具输出长度必须 <= maxOutputChars（任意阈值） | — | —（L0） | `tests/formal/memory-and-defects.test.ts` | `src/tools/executor.ts` `truncateText` 预算修复 |
| MEM-D5 | 缺陷回归：keyed 读超时后释放幂等键，后续同键调用可正常执行 | `keyedReadTimeoutTest` | `spec/quint/tool_executor.qnt` | `tests/formal/memory-and-defects.test.ts`, `tests/refinement/tool_executor.mbt.test.ts` | `invokePrepared` 的 `isKeyed && !isKeyedWrite` 超时释放分支 |
| MEM-D6 | 缺陷回归：弱相关记忆不通过召回门限 | — | —（L0） | `tests/formal/memory-and-defects.test.ts` | `src/context/memory.ts` / `src/context/sqlite-memory.ts` 覆盖率打分修复 |

| UI-U1 | 浮层状态良构：overlay 恒为合法枚举值；从任意浮层都能经 CLOSE/ESC 回到 none | `inv_UI_overlay_valid`, `openCloseFocusTest` | `spec/quint/ui_interaction.qnt` | `tests/formal/ui-interaction.invariants.test.ts`, `tests/refinement/ui_interaction.mbt.test.ts` | `src/cli/state/interaction-machine.ts` XState 机器与 `src/cli/state/interaction.ts` `reduceOverlay` |
| UI-U2 | 退出确认约束：只有对话态且无输入时才允许 Ctrl+C 二次确认退出；忙时 Ctrl+C 只中止不退出 | `inv_UI_exit_requires_idle`, `ctrlCDoublePressExitsTest`, `busyCtrlCAbortsNotExitsTest` | `spec/quint/ui_interaction.qnt` | `tests/formal/ui-interaction.invariants.test.ts`, `tests/refinement/ui_interaction.mbt.test.ts` | `decideCtrlC` 与 `src/cli/App.tsx` Ctrl+C 分支（`assertNever` 穷举） |
| UI-U3 | Esc 优先级：关浮层 > 中止活跃轮次 > 清空输入 > noop；浮层关闭后焦点回到 Composer | `escapeClearsInputOrClosesTest` | `spec/quint/ui_interaction.qnt` | `tests/formal/ui-interaction.invariants.test.ts`, `tests/refinement/ui_interaction.mbt.test.ts` | `decideEscape`、`deriveFocus`、`isComposerActive` |
| UI-U4 | Ctrl+C 决策随机属性：忙时只中止；对话态有输入先清空；连续两次确认才退出 | — | —（L0：`decideCtrlC` 纯函数属性） | `tests/formal/ui-interaction.invariants.test.ts` | `decideCtrlC` 全分支 |
| UI-U5 | Esc 决策随机属性与焦点互斥：composer/help/modal 唯一归属，鼠标追踪/斜杠面板派生一致 | — | —（L0：`decideEscape`/`FocusState` 属性） | `tests/formal/ui-interaction.invariants.test.ts` | `decideEscape`、`deriveFocus`、`isModalOverlay`、`shouldEnableMouseTracking`、`isSlashPaletteActive` |
| UI-U6 | XState 图路径覆盖：`@xstate/graph` 最短路径覆盖全部 6 个状态并回放真实 actor | — | —（L0：`@xstate/graph` 模型路径测试） | `tests/formal/ui-interaction.invariants.test.ts` | `createInteractionMachine` / `INTERACTION_EVENTS` |
| UI-T1 | 单会话 single-flight：同一会话任意时刻至多一个活跃请求；连点提交只会入队 | `inv_T1_single_inflight`, `doubleSubmitQueuesTest` | `spec/quint/ui_turn.qnt` | `tests/formal/ui-turn-protocol.invariants.test.ts`, `tests/refinement/ui_turn.mbt.test.ts` | `TurnGate.submit/isRunning` 与 `useAgentController.runOneTurn` |
| UI-T2 | FIFO 队列：完成顺序 == 提交顺序，重启请求的 requestId 单调递增 | `inv_T2_fifo_started`, `fifoDrainTest` | `spec/quint/ui_turn.qnt` | `tests/formal/ui-turn-protocol.invariants.test.ts`, `tests/refinement/ui_turn.mbt.test.ts` | `TurnGate.finish` 的队首排空与 `queueOf` |
| UI-T3 | 启动记账：started 数量 == 完成 + 中止 + 当前活跃，无重复启动 | `inv_T3_started_accounting`, `abortDropsQueueAndLateChunkTest` | `spec/quint/ui_turn.qnt` | `tests/formal/ui-turn-protocol.invariants.test.ts`, `tests/refinement/ui_turn.mbt.test.ts` | `TurnGate.started/completed/abortedPrompts/activeId` |
| UI-T4 | 提示词守恒：每个提交 prompt 恰落入 started/queue/steered/dropped 之一，steering 按 FIFO 取走队列 | `inv_T4_prompt_accounting`, `abortThenSubmitWhileSettlingTest`, `steeringTest` | `spec/quint/ui_turn.qnt` | `tests/formal/ui-turn-protocol.invariants.test.ts`, `tests/refinement/ui_turn.mbt.test.ts` | `TurnGate.consumeSteering`、`abort` 后新提交队列与 `snapshot` |
| UI-T5 | 中止丢弃不可复活：abort 清空旧队列，被丢弃 prompt 不会回到 queue/steered/started | `inv_T5_dropped_never_revived` | `spec/quint/ui_turn.qnt` | `tests/formal/ui-turn-protocol.invariants.test.ts`, `tests/refinement/ui_turn.mbt.test.ts` | `TurnGate.abort.droppedQueue` 与 `acceptsEvent` 门控 |
| UI-T6 | 过期事件不落地：旧 requestId / 已中止请求的 delta 事件永不写入当前轮次 | `inv_T6_stale_never_applied`, `staleChunkIgnoredTest` | `spec/quint/ui_turn.qnt` | `tests/formal/ui-turn-protocol.invariants.test.ts`, `tests/refinement/ui_turn.mbt.test.ts` | `TurnGate.acceptsEvent` 与 `useAgentController` `onEvent` 首行门控 |
| UI-S1 | 会话切换 token 记账：current 只来自最近一次提交 token，token 严格递增 | `inv_S1_current_from_committed_token`, `latestWinsTest`, `staleAfterLatestTest` | `spec/quint/ui_switch.qnt` | `tests/formal/ui-switch.invariants.test.ts`, `tests/refinement/ui_switch.mbt.test.ts` | `LatestGate.issue/isCurrent` 与 `useAgentController` 的 `switchGateRef`/`inspectionGateRef`/`hubGateRef` |
| UI-S2 | latest-wins：任意回包顺序下只有最新 token 生效，旧回包永不覆盖新状态 | `inv_S2_latest_settled_wins`, `staleBeforeLatestTest` | `spec/quint/ui_switch.qnt` | `tests/formal/ui-switch.invariants.test.ts`, `tests/refinement/ui_switch.mbt.test.ts` | `LatestGate.isCurrent` 与 `switchSession`/`refreshInspectionData`/`openSessionHub` 提交点 |
| UI-R1 | 渲染几何与健壮性：StatusHud 随机 props/宽度下不抛异常、非空、行宽不超过终端宽度 | — | —（L0：ink-testing-library 渲染约束） | `tests/formal/ui-render.invariants.test.ts` | `src/cli/components/StatusHud.tsx` |
| UI-R2 | 渲染状态切换：exitArmed false→true→false 旧状态文本无残留，提示互斥 | — | —（L0：ink-testing-library 状态切换） | `tests/formal/ui-render.invariants.test.ts` | StatusHud `exitArmed` 分支 |
| UI-R3 | 面板渲染互斥：SlashPalette 空列表返回空；非空时选中游标至多一行且命令/行宽受约束 | — | —（L0：ink-testing-library 面板渲染） | `tests/formal/ui-render.invariants.test.ts` | `src/cli/components/SlashPalette.tsx` |
