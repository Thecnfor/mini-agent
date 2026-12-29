# PR #2 深度 Code Review、内核加固（#3–#7）与新架构（#8–#12）最佳实践评审

> 分支：`fix/core-hardening-and-pr2-review`（基于 `origin/main` `246ba6f`）
> 范围：本轮完成 PR #2 缺陷修复、`#3–#7` 内核加固、形式化验证架构升级与 `#8–#12` 评审蓝图；**未拆包改造 `#8–#12`**，**未推送远端或修改 GitHub Issue**。

---

## 一、PR #2 (`246ba6f`) 深度 Code Review 报告

### 1.1 亮点肯定
- 三层形式化金字塔（`L0 fast-check/@xstate/graph/ink-testing-library` + `L1 Quint MBT` + `L2 Quint temporal → TLC`）设计扎实，避免了 Quint / TLA+ 双份维护。
- 变异反例自检（移除 `weakFair` 或 `finishOkDrain` 要求 TLC 必报反例）有效防止活性定义退化成永真。
- MCP `CallToolResult` 协议对齐、`truncate-budget` + `ToolArtifactStore` 溢出机制以及 D1–D6 修复方向正确。
- **状态校正（`#6`）**：PR #2 实际已在 `src/runtime/turn-runner.ts` 中补齐了 **Step 4 收尾总结** 的 `llm_response` 与 `llm_call` Trace；`#6` 真正剩余缺口是 **Phase B 摘要压缩的 `llm_call` Trace** 与 **`omitTools` 缓存降级告警**。

### 1.2 新发现并已修复的 3 类隐患

| 级别 | 位置 | 问题 | 修复方案 |
| --- | --- | --- | --- |
| **High** | `src/tools/artifact-store.ts`、`src/tools/read-tool-output.ts`、`src/tools/executor.ts` | 其余存储均按 `userId` 隔离，但溢出产物平铺且读取未校验 `userId` 归属；`readSidecar()` 为死代码；`.txt`/`.json` 双写无孤儿回滚。 | `sidecar` 写入可选 `userId`；`read()` 调用 `readSidecar()` 校验归属（越权与不存在统一抛 `NOT_FOUND`）；`json` 写失败回滚删除 `.txt`；`executor.ts` 正常/重放路径均透传 `ctx.userId`；无归属标记的历史产物向后兼容。 |
| **High** | `src/tools/code-mode.ts` | `setInterruptHandler` 未检查 `ctx.signal.aborted`；`String(context.dump(errHandle))` 对 Error 对象输出 `"[object Object]"`；Promise 返回值未明确拒绝；存在死变量 `nestedSeq`。 | 确认 `newAsyncContext()` 创建的 `runtime` 由 `context.dispose()` 自动释放（`ownedLifetimes:[runtime]`），避免 double-free；增加调用前 `signal.aborted` 守卫与中断回调检查；新增 `formatQuickJsError`；区分 `ABORTED` 与 `TOOL_TIMEOUT`；经 `getPromiseState` 明确拒绝未解包 Promise；清理死变量 `nestedSeq`。 |
| **Medium** | `src/cli/state/turn-gate.ts`、`src/cli/hooks/useAgentController.ts` | 为 MBT `snapshot()` 引入的 `started`/`completed`/`abortedPrompts`/`steered` 数组在生产 CLI 长会话中会无界增长。 | 新增 `TurnGateOptions.trackHistory`（默认 `true` 兼容测试）；生产 CLI 传 `{ trackHistory: false }`，物理消除长会话内存泄漏。 |

> 补充说明（`code-mode`）：同步 JS 死循环会阻塞 Node 事件循环，因此定时器触发的 `abort()` 在单线程同步循环中无法抢占；但通过异步嵌套工具调用（`invokeTool`）触发的 `abort()` 会在回到 QuickJS 后立即被 `setInterruptHandler` 拦截并抛出 `ABORTED`。

### 1.3 形式化验证流水线架构评审与治理
- **发现**：`package.json` 的 `formal:run` 硬编码了冗长的 `quint run ...` 命令串，与 `scripts/formal-verify.ts` 维护着双份 `safetyTargets` / `invariants` 清单，新增不变量容易漏跑。
- **治理**：
  1. 新建单一真源 `scripts/formal-targets.ts`；
  2. 新建 `scripts/formal-run.ts` 读取单一真源并替换 `package.json` 硬编码命令；
  3. `scripts/formal-verify.ts` 改为导入 `SAFETY_TARGETS` / `LIVENESS_TARGETS`；
  4. `scripts/check-formal-registry.ts` 新增校验项 6，强制每个 `.qnt` 的全部 `inv_*` 与 `live_*` 100% 落入 `formal-targets.ts`；
  5. 升级 `docs/formal/ARCHITECTURE.md` 固化「单一真源机械闭环 / 生产代码零测试膨胀 / 故障注入 MBT」三大原则。

---

## 二、Issues `#3–#7` 修复总结与验证矩阵

| Issue | 核心改动 | 关键文件 | 形式化 / 回归测试 |
| --- | --- | --- | --- |
| **#3** | keyed 写调用前已中止不抢锁；执行中 Abort 保留 `in_progress` 锁并抛 `ABORTED`；`complete()` 独立 `try/catch`，keyed 写失败保留锁并返回 `AMBIGUOUS_OUTCOME`（`retryable: false`），keyed 读释放键并返回可重试错误。 | `src/tools/executor.ts` | `spec/quint/tool_executor.qnt`（新增 `callAbort`、`callCompleteError`、4 个场景测试）、`tests/refinement/tool_executor.mbt.test.ts`、`tests/formal/aci-executor.model.test.ts`（`EXEC-A9`） |
| **#4** | `SessionStore` 增加可选 `appendBatch`（SQLite 单 `SAVEPOINT` 事务、InMemory 副本原子提交）；`turn-runner` 正常与合成 `ABORTED` 工具结果整批原子落盘；Step 4 与 Phase B `catch` 显式重抛 `AbortError`。 | `src/session/types.ts`、`src/session/sqlite-store.ts`、`src/session/memory-store.ts`、`src/runtime/turn-runner.ts`、`src/context/compactor.ts` | `spec/quint/session_cas.qnt`（`appendBatchCas`、`staleBatchAppend`、`CAS-I6`）、`tests/refinement/session_cas.mbt.test.ts`、`tests/formal/session-cas.model.test.ts`、`tests/runtime-batch-and-abort.test.ts` |
| **#5** | `SCHEMA_VERSION` 升至 `3`，拆分 `v0/v1→v2→v3` 增量迁移（`PRAGMA table_info` 幂等补列）；补齐 `memories_au` FTS5 `AFTER UPDATE` 触发器并重建索引；新增 `AgentDatabase.pruneExpired()`；`SqliteIdempotencyStore` 与 `SqliteTraceStore` 改惰性节流清理（无 `setInterval`）+ 显式 `pruneExpired()`。 | `src/storage/sqlite.ts`、`src/tools/idempotency.ts`、`src/trace/sqlite-store.ts` | `tests/sqlite-migrations-and-prune.test.ts`（v1/v2 升级、`UPDATE` 同步 FTS5、节流清理与超期/超上限清理） |
| **#6** | 新增 `LLMCacheDegradation` 与 `LLMCallPhase`（`step` / `wrap_up` / `compaction`）；`OpenAICompatibleProvider` 在流式与非流式路径首次/记忆化触发 `omitTools` 时填充 `cacheDegraded`；Phase B 通过 `onLlmCall` 写入 `kind: 'llm_call', phase: 'compaction'` Trace（不污染既有单步 `llm_response` 计数）；发出显式 `cache_degraded` 事件。 | `src/llm/provider.ts`、`src/llm/openai-provider.ts`、`src/trace/types.ts`、`src/types/events.ts`、`src/context/compactor.ts`、`src/context/engine.ts`、`src/runtime/turn-runner.ts` | `tests/observability-step6.test.ts` |
| **#7** | 在 `src/context/memory.ts` 抽离统一 `scoreMemoryQuery`：中英文轻停用词降权（`0.1`）+ 平滑 IDF（`1 + ln((N+1)/(df+1))`）加权覆盖率，值域严格 `[0, 1]`；SQLite 与 InMemory 两端复用同一打分函数，同语料分数一致。 | `src/context/memory.ts`、`src/context/sqlite-memory.ts` | `tests/formal/memory-and-defects.test.ts`（`M3` 同语料一致性 + 中英文混合泛词/实体词 Top-3 回归 + `D6`） |

---

## 三、Issues `#8–#12` 新架构最佳实践深度评审（本轮不拆包编码）

### 3.1 总体评价：**方向优秀，接近最佳实践**
1. **`Thin-Proxy + 端侧每用户独立 Agent`**：服务端无状态、不托管 Agent 循环与长连接状态机，极适合 Web SaaS 与 Electron 桌面端横向扩展。
2. **`Shared Action + 固定元工具 + Surface.observe()`**：将高频变化的页面能力放入动态语义快照而非 `tools[]`，从根源保住了核心 **Prefix KV-Cache 不变量**。
3. **协作指针仅作视觉投影与 HITL 门控**：底层仍走原生 `defineAction` 执行而非脆弱的 DOM 模拟点击，兼具可观测性与稳定性。

### 3.2 四大核心风险与最佳实践修订建议

| Issue | 原设计风险 | 建议修订方案 |
| --- | --- | --- |
| **#8 包边界** | PR #2 新增了 `quickjs-emscripten`、`@modelcontextprotocol/sdk`、`write-file-atomic`，叠加原有的 `openai`、`gpt-tokenizer`、`mathjs`、`cheerio`，直接拆包会破坏 `@mini-agent/core` 零 Node 与浏览器包体目标。 | `@mini-agent/core` 保持**极简纯 Web 标准微核**（原生 `fetch` SSE + 零依赖可插拔 `Tokenizer`）；重型与 Node 工具拆入 `@mini-agent/tools-node`；根包 `mini-agent` 保留兼容 re-export。 |
| **#9 固定元工具** | 纯固定元工具（`ui_act({ actionId, args })`）把参数折叠进动态 JSON，在中弱模型上参数幻觉率高于原生 Function Calling。 | 采用**混合策略**：跨路由高频变化的页面操作走固定元工具 + 动态语义快照，少量核心全局能力保留原生 Function Calling 逃生舱；配套 Zod 校验失败的自动自愈提示。 |
| **#10/#11 前端融合** | 常驻全局 `MutationObserver` + `ResizeObserver` + `IntersectionObserver` 容易在大表格/虚拟滚动 SPA 中产生性能抖动与“DOM 状态 vs 组件内存态”双真源冲突。 | **逻辑与 DOM 解耦**：Action 与页面状态统一由 `defineAction` / `Surface` 显式注册，`data-agent-id` 仅作为协作指针的轻量坐标锚点，Observer 按需挂载。 |
| **#12 薄代理安全** | 端侧浏览器不可信，仅靠配额与模型白名单仍可能被滥用为通用 LLM 反代中转；前端协作指针确认不能充当安全鉴权边界。 | 采用**实用中间态防线**：鉴权 + 模型/参数白名单 + 单用户并发锁与时间窗口 Token/费用配额硬顶 + **服务端强制注入/校验应用级 System Prompt 前缀**；仍保持无状态不跑循环。写操作最终权限校验必须落在业务 API 层。 |

### 3.3 配套形式化验证演进蓝图（与 `docs/formal/ARCHITECTURE.md` §8.2 对齐）
- **`CURSOR`（`#11`）**：`spec/quint/co_cursor.qnt` + `co_cursor_liveness` + Shadow DOM MBT，验证 Abort/卸载/路由切换后零悬空确认态、零误执行写操作，并配去掉 `weakFair` 的 TLC 变异反例自检。
- **`GW`（`#12`）**：`spec/quint/gateway_quota.qnt`，验证单用户并发锁死、窗口配额不越界、异常不泄露并发槽以及未授权/篡改系统前缀必拒。
- **`ACT` / `WEB`（`#9/#10`）**：`fast-check` 属性测试验证跨路由 `staticPrefixHash` 恒定不变、`agent.act()` 与 `agent.run()` 护栏一致性、以及 `Surface.observe()` 确定性过滤。
