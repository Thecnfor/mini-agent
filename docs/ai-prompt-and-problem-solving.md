# AI Prompt 与问题解决记录

`mini-agent` 的 AI 协作方式：约束先行 → 不变量审计 → 压测验证 → 人工纠偏。以下记录关键 Prompt 与已解决问题的根因、方案与验证。

## 1. AI Prompt 记录

| 场景 | 关键 Prompt 约束 | 暴露的风险 | 最终方案与验证 |
| :--- | :--- | :--- | :--- |
| 核心 Runtime 边界设计 | “从零实现 TypeScript Agent Harness，禁止任何 Agent 框架；`openai` SDK 只作 thin transport；列出哪些信息放 system、哪些放 user 尾部、哪些跨轮剥离。” | 把时间戳、待办和召回记忆拼进 system prompt；每轮请求期原地 mask 旧工具输出，击穿前缀缓存。 | 冻结 [PromptCatalog](src/prompts/catalog.ts) 与按名排序的工具 Schema；正常轮次保持 Append-Only；记忆首轮持久化到首条 user 消息；收尾保留 tools 并传 `toolChoice: 'none'`。真实 100 轮缓存命中率 97.97%。 |
| ACI 工具与幂等安全 | “以并发批处理和网络超时为假设审查 `ToolExecutor`：`[todo.add, todo.list]` 同批调用、写工具超时会有什么副作用？” | 所有 read 提前到 write 前并发，同批读到旧状态；单一布尔 `idempotent` 把超时写操作标为可重试。 | 屏障分段因果调度；三级幂等 `natural / keyed / non_idempotent`；`IdempotencyStore` 台账；结果未知的写超时返回 `AMBIGUOUS_OUTCOME (retryable: false)`。 |
| 存储层压测驱动选型 | “基于 100 轮串行压测耗时曲线定位瓶颈，给出零原生编译依赖的替代方案与验证标准。” | JSONL 每次带 `expectedVersion` 的 `append` 全量重放文件，写开销随轮数平方增长。 | 内置 `node:sqlite` WAL + `UPDATE ... WHERE version=?` CAS + FTS5 `bm25()` 触发器同步；`lru-cache` / `p-timeout` / `p-retry` 取代手写基建。 |
| 需求对标深度审计 | “逐条对照需求审查 `src/` 与 `tests/`：找崩溃恢复边界、多用户串数据、错误码矛盾和碰巧通过的误绿测试。” | 压缩锚点写入合成 ID、Trace 查询缺 `user_id`、`keyed` 写超时语义矛盾、熔断收尾测试永不命中。 | 逐项最小修复并补回归测试，见第 2 节；`pnpm test` 通过 15 suites / 67 passed。 |

### 运行时提示词设计

- 系统提示词 [catalog.ts](src/prompts/catalog.ts) 版本化且纯静态：无时间戳、待办、记忆，保证 index 0 字节稳定。
- 压缩提示词要求输出固定 XML 交接段落：`<user_goals>` / `<verified_facts_and_decisions>` / `<tool_findings>` / `<active_todos>` / `<open_constraints>`；LLM 摘要失败时回退确定性规则摘要。
- 收尾提示词区分 `max_steps` 与 `circuit_breaker`，明确禁止继续调用工具。
- `search` / `read_docs` 输出统一包裹 `<untrusted_tool_output>`；冷启动记忆以 `<recalled_memory>` 附在首轮 user 消息尾部，并声明其优先级低于当前用户指令。

## 2. 问题解决记录

| 问题 | 根因 | 解决与验证 |
| :--- | :--- | :--- |
| Prefix KV-Cache 三处隐性击穿 | 请求期滑动 mask 旧工具输出；记忆临时拼到最后一条 user；收尾传 `tools: []` | 只掩码已落盘的 `mask_checkpoint` ID；首轮记忆持久化到 `memoryAttachments`；收尾保留冻结 tools + `toolChoice: 'none'`（400 记忆化降级）；`context-compaction.test.ts` |
| 同批 `[todo.add, todo.list]` 读到旧状态 | 所有 read 提前到 write 前并发 | 屏障分段因果调度：连续 read 并发，write 与校验失败作为串行屏障；`idempotency-and-aci.test.ts` |
| 写工具超时重试产生重复副作用 | 单一 `idempotent` 布尔，`TOOL_TIMEOUT` 默认可重试 | 三级幂等 + `IdempotencyStore.claim()` + `AMBIGUOUS_OUTCOME`；`keyed` 仅对 `UPSTREAM_TRANSIENT` 自动重试；`idempotency-and-aci.test.ts` |
| 会话 CAS 写放大 | JSONL 全量重放文件，复杂度 O(N²) | `node:sqlite` WAL + 乐观锁 `UPDATE ... WHERE version=?` + `SAVEPOINT`；重启恢复测试 `session.test.ts` |
| 小窗口每轮重复压缩 | 固定前缀（system + tools）占满预算，低水位不可达 | `computeEffectiveWaterMarks` 按 `budget - fixedTokens` 计算有效水位；Phase A 提前收口；Phase B 无缩减防抖；`context-compaction.test.ts` |
| 压缩永久失效 | 崩溃残留的合成消息 `syn_*` ID 被写入 `upToMessageId`，切片锚点失配 | 倒序跳过 `syn_*` 取真实持久化消息 ID；`context-compaction.test.ts` |
| Trace 跨用户串数据 | 查询只按 sessionId 过滤 | 查询支持 `{ userId }` 过滤；Schema v2 复合索引 `idx_trace_spans_user_session`；`session-cas-and-trace.test.ts` |
| 损坏配置被静默清空 | 解密异常被吞掉视为空配置 | 仅文件不存在视为空，已有文件解密失败直接抛错；`secret-store.test.ts` |
| 会话操作竞态与死锁 | rename/delete 只查 `isBusy()` 未加锁；互换重命名锁序冲突 | 统一走 `sessionLock.run`；双锁按字典序获取；`session.test.ts` / `session-cas-and-trace.test.ts` |
| 熔断收尾测试误绿 | 断言 `req.tools.length === 0`，与保留冻结 tools 矛盾 | 改断言 `toolChoice === 'none'` 且 synth 被调用；`runtime-loop.test.ts` |
| `prefixHash` 抖动 | 对前 3 条动态消息整体哈希 | 锚定 `staticPrefixHash + latestCompaction + maskedMessageIds + 首条 user 消息`；`context-compaction.test.ts` |
| 其他一致性收敛 | 默认值漂移、中断恢复状态失真、配置热切换破锁、DeepSeek 缓存计数与流式 `<think>` 缺失 | 超时/截断默认值收敛到 `src/tools/constants.ts`；未完成 tool_call 恢复为 `INTERRUPTED`；切换模型前 abort 旧轮次；Provider 读取 `prompt_cache_hit_tokens` 并拆分 `<think>`；`parser.test.ts` / `openai-provider.test.ts` |

## 3. 验证

```bash
pnpm typecheck   # 通过
pnpm build       # 通过
pnpm test        # 15 suites / 67 passed（1 个 live 用例按设计跳过，零 API Key）
RUN_LIVE_LLM_TESTS=1 LLM_API_KEY=... pnpm test   # 可选真实接口冒烟
pnpm bench:scale                                  # 确定性 10,000 轮 / 500k 上下文
pnpm bench:live                                   # 真实 API 100 轮串行 + 10×10 并发
```

实测基准数据见 [benchmarks.md](benchmarks.md)。
