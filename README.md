# mini-agent

不依赖 Agent 框架的 TypeScript Agent Harness。核心 Runtime、上下文引擎、提示词目录、工具调度与幂等执行、会话隔离与乐观锁、Trace 全量手写；底层 HTTP/Schema/计算/Token/检索与终端 UI 复用成熟库：

- **LLM / Schema / 计算 / Token / 并发原语**：`openai`、`zod` v4、`mathjs`、`gpt-tokenizer`、`tokenlens`、`lru-cache`、`p-retry`、`p-timeout`
- **存储与全文检索**：Node 原生 **`node:sqlite`**（SQLite WAL + ACID 事务 + 原子 CAS + **FTS5 `bm25()`** 中文 bigram/英文倒排索引，零原生编译依赖）
- **终端 UI**：`ink` 8 + `react` 19 + `@inkjs/ui` + `@ink-tools/ink-mouse` + `figures` + `pretty-ms` + `cli-truncate`
- **Markdown**：`marked` + `marked-terminal`
- **配置 / CLI / 环境变量 / 网页解析**：`conf`（加密配置存储）、`commander`、`dotenv`、`cheerio`

`src/` 目录不含 MockProvider 或硬编码密钥。填入一个 `LLM_API_KEY` 即可使用全部 6 个内置工具：

> **评审快速导航**：[系统架构 (§2–§5)](#2-系统架构) · [AI Prompt 与问题解决记录](docs/ai-workflow-log.md) · [基准与实测结果](docs/benchmarks.md)

- **联网搜索 (`search`)**：DeepSeek 配置下复用同一把 Key 调用 `/v1/tools/search`，失败自动回退 DuckDuckGo HTML → Wikipedia；输出自动包裹 `<untrusted_tool_output>` 防注入边界。
- **实时天气 (`weather`)**：接入免 Key Open-Meteo Geocoding + Forecast API，区分 `NOT_FOUND` 与可重试 `UPSTREAM_TRANSIENT`。
- **安全计算 (`calculator`)**：`mathjs` 解析后走 AST 节点/函数/符号白名单求值；保留精确安全整数，不因 `toPrecision(12)` 截断。
- **窗口待办 (`todo`)**：单工具聚合 `add/list/complete/remove` + `superRefine` 校验 + 按动作分级并发/幂等（`list` 只读并发、`complete/remove` 自然幂等、`add` 支持 `idempotencyKey` 去重）。
- **长期记忆 (`memory`)**：支持按需 `search/save/list/remove`，拒绝写入密钥/令牌类敏感文本，`save` 使用语义幂等键去重。
- **受控文档读取 (`read_docs`)**：只读访问 allowlist 文档根（默认 `README.md` 与 `docs/`），支持 `list/read/search` 与行号分页，使用 `realpath` 拦截路径穿越、软链逃逸及 `.env` / `data/` 等敏感目录。

---

## 1. 快速运行

环境要求：Node.js 22.5+（内置 `node:sqlite`，推荐 `pnpm`）。

```bash
pnpm install
pnpm cli
```

### 加密配置

首次运行 `pnpm cli` 时，若无 `LLM_API_KEY` 环境变量且尚无加密配置，会进入配置向导：

- 支持多套 Profile（DeepSeek、OpenAI、自定义 OpenAI 兼容接口），随时用 `/config` 切换、新增或删除。
- 保存时通过 `conf` 写入 `./data/config.enc.json`（权限 `0600`，`data/` 已在 `.gitignore` 忽略）。密钥由本机主机名、用户名与目录路径派生，定位为本机防明文落盘与防误提交；生产部署可替换为 OS Keychain 或 KMS。
- 已有加密配置文件解密失败时直接报错，不会静默覆盖原有配置。
- 仍支持通过环境变量 `LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL` 临时覆盖。

### 终端快捷键与四页仪表盘

正常对话模式下关闭终端鼠标捕获，保留原生滚轮与拖选复制；打开会话总览或仪表盘时启用鼠标悬停与点击。

| 输入 / 快捷键 | 作用 |
| :--- | :--- |
| `←`（空输入）/ `Ctrl+S` / `/sessions` | 会话总览 TUI（运行中 / 待输入 / 已完成分组、新建、重命名、删除） |
| `/model` | 自动探测当前接口可用模型并切换（切换前安全中止旧锁上的活跃轮次） |
| `1` / `2` / `3`（空窗口） | 触发示例场景 |
| `Alt+1~9` / `Tab`（空输入） | 切换会话窗口 |
| `Ctrl+O` / `/inspect` | 打开四页仪表盘（`1:上下文` / `2:工具` / `3:链路` / `4:记忆`） |
| `Ctrl+L` / `/todos` | 查看当前窗口待办 |
| `/memory` | 直达记忆页（管理 `data/mini-agent.db` 中的 `memories` / FTS5 表） |
| `Ctrl+T` | 展开 / 收起思考过程 |
| `/compact` | 手动触发两阶段检查点压缩 |
| `/config` | 管理加密多配置 |
| `/clear` | 清屏（保留持久化对话记录） |
| `Enter`（生成中） | 实时引导：当前步骤完成后注入上下文转向 |
| `Esc` | 中断当前窗口生成，或关闭当前面板 |
| `Ctrl+C ×2` | 退出程序 |

### 校验与测试

```bash
pnpm typecheck   # tsc --noEmit
pnpm build       # 输出 dist/
pnpm test        # vitest run（零 Key 离线全测）
```

可选真实 API 冒烟测试：

```bash
RUN_LIVE_LLM_TESTS=1 LLM_API_KEY=your_key pnpm test
```

基准测试（全部位于 `tests/bench/`，普通 `pnpm test` 不会执行）：

```bash
pnpm bench:scale                 # 10,000 轮 / 500k 上下文，确定性 LLM，不消耗 API
set -a; source .env; set +a
pnpm bench:live                  # 真实 API：100 轮串行 + 10 会话 × 10 轮并发
pnpm bench                       # 运行全部基准（需同时设置 RUN_BENCH_SCALE=1 与 RUN_LIVE_BENCH=1）
```

结果默认写入 `/tmp/mini-agent-bench-*.json`，可用 `BENCH_OUT=/path/report.json` 覆盖。

---

## 2. 系统架构

```mermaid
flowchart LR
    CLI["Ink 8 + React 19 CLI (src/cli/App.tsx + hooks)"] --> RT["AgentRuntime (src/runtime/agent.ts)"]
    RT --> Lock["SessionLock (SessionLockManager)"]
    RT --> Store["SessionStore (Memory / SQLite WAL + CAS version)"]
    RT --> Ctx["ContextEngine (src/context/engine.ts)"]
    Ctx --> Prompts["PromptCatalog (src/prompts/catalog.ts)"]
    RT --> LLM["OpenAICompatibleProvider (SSE + cache metrics)"]
    RT --> Exec["ToolExecutor (barrier batch + p-timeout + p-retry)"]
    Exec --> Idem["IdempotencyStore (lru-cache / SQLite ledger)"]
    Exec --> Reg["ToolRegistry (frozen, sorted schemas)"]
    Reg --> Tools["calculator / search / weather / todo / memory / read_docs"]
    RT --> Mem["MemoryStore (Memory / SQLite FTS5 bm25)"]
    RT --> Trace["TraceSink & TraceReader (Memory ring / SQLite)"]
```

### 模块职责

| 模块 | 职责与核心设计 |
| :--- | :--- |
| `src/prompts/catalog.ts` | 唯一版本化提示词源（`PROMPT_CATALOG_VERSION = '2026.1'`），静态 XML 系统提示词、结构化 XML 压缩交接提示词、区分 `max_steps` 与 `circuit_breaker` 的收尾提示词、`<untrusted_tool_output>` 隔离函数 |
| `src/context/engine.ts` | `ContextEngine`：封装前缀指纹（`promptFingerprint` / `prefixHash`）、Append-Only Wire 构建、两阶段检查点压缩与精确 Token 拆解（不再通过字符串前缀猜测掩码） |
| `src/runtime/agent.ts` | 精简门面，编排 `turn-runner.ts`、`circuit-breaker.ts`、`todo-access.ts`，对外统一暴露 `getTraceSpans`、`listMemories`、`addMemory`、`removeMemory`、`getToolDescriptors`、`getMaxStepsPerTurn` |
| `src/storage/` | `AgentDatabase` + `createSqliteStores()`：单库 `data/mini-agent.db`（WAL、`busy_timeout=5000`、`foreign_keys=ON`、`SAVEPOINT` 嵌套事务），统一承载会话、记忆 FTS5、幂等台账与 Trace |
| `src/session/sqlite-store.ts` | $O(1)$ 原子 `UPDATE ... WHERE version=?` CAS 更新、$O(\log N)$ 索引会话列表、`ON UPDATE/DELETE CASCADE` 原子重命名与级联删除 |
| `src/context/sqlite-memory.ts` | SQLite FTS5 外部内容表 + `INSERT`/`DELETE` 触发器同步 + 中文 bigram/英文预切词 `bm25()` 排序 |
| `src/tools/executor.ts` | 屏障分段并发调度、`p-timeout` + `AbortSignal.any` 超时、`p-retry` 有界抖动重试、三级幂等与 `AMBIGUOUS_OUTCOME` 保护 |
| `src/tools/idempotency.ts` | `IdempotencyStore` 接缝（`lru-cache` 内存 TTL 缓存与 SQLite `idempotency_keys` 持久化台账） |
| `src/trace/sqlite-store.ts` | 持久化 Trace 瀑布流，支持 `(user_id, session_id)` 复合索引隔离，重启后可直接回放历史轮次 Span |
| `src/llm/openai-provider.ts` | SSE 流式解析、跨 chunk `<think>` 拆分、同轮 `reasoning_content` 保留（自动识别推理模型）、记忆化降级 `stream_options` 与 `tool_choice: 'none'`、兼容 OpenAI `cached_tokens` 与 DeepSeek `prompt_cache_hit_tokens` |
| `src/cli/hooks/` | 从原 1,424 行 `App.tsx` 拆出 `useAgentController` 与 `useSlashCommands`，统一配置切换前中止旧锁轮次与会话重命名/删除状态清理 |

---

## 3. 上下文与 Prefix KV Cache 设计

1. **前缀字节级不可变**：
   - `DEFAULT_SYSTEM_PROMPT` 静态冻结，不含时间戳、待办或动态记忆。
   - `ToolRegistry.freeze()` 按字典序排序工具 Schema 并缓存。
   - 取消逐轮滑动的 `maskOldObservations`，改为只在检查点写入时修改前缀。
   - 达到 `maxStepsPerTurn` 或连续 3 次相同失败熔断时，收尾调用**保留冻结的 `tools`**，改传 `toolChoice: 'none'`（若网关返回 HTTP 400 拒绝该字段，则记忆化降级并移除 `tools`）。
2. **两阶段检查点压缩（高水位 75% → 低水位 35%）**：
   - **Phase A（免 LLM 观测掩码检查点）**：把旧轮次中超过阈值的工具输出 ID 持久化进 `mask_checkpoint` 记录。若仅靠掩码就降到低水位以下，直接结束，零 LLM 调用成本。
   - **Phase B（结构化 XML 摘要检查点）**：仍高于低水位时，按原子 Turn 边界丢弃旧轮次，调用 `COMPACTION_SYSTEM_PROMPT` 生成包含 `<user_goals>` / `<verified_facts_and_decisions>` / `<tool_findings>` / `<active_todos>` / `<open_constraints>` 的交接摘要，并校验所有未完成 `todo` 短 ID。LLM 摘要失败时自动回退规则摘要。
3. **推理链策略（`retainReasoningInTurn: 'auto'`）**：
   - 同一用户轮次的多步工具调用内保留 `reasoning_content`（兼容 DeepSeek-R1 等推理模型协议）；跨用户轮次自动剥离，避免 Token 膨胀和旧推理噪声。
4. **缓存命中观测**：
   - 同时提取 `usage.prompt_tokens_details.cached_tokens` 与 DeepSeek 顶层 `usage.prompt_cache_hit_tokens`，在状态栏和仪表盘展示缓存命中率与 `prefixHash`。

---

## 4. ACI 与幂等重试设计

1. **屏障分段因果调度（`ToolExecutor.executeBatch`）**：
   - 先解析并按 `classifyCall(input)` 分类每个调用；连续的 `read` 调用并发执行，遇到 `write` 或校验错误作为屏障串行执行，避免 `[todo.add, todo.list]` 同批乱序读到旧状态。
2. **三级幂等语义与安全重试**：
   - `natural`（如 `calculator`、`weather`、`search`、`read_docs`、`todo.list/complete/remove`）：仅对 `TOOL_TIMEOUT` 或 `UPSTREAM_TRANSIENT` 做有界重试（默认 1 次，带抖动退避）。
   - `keyed`（如带 `idempotencyKey` 的 `todo.add`、`memory.save`）：执行前调用 `IdempotencyStore.claim()`；已成功直接返回缓存结果并标记 `replayed: true`，进行中返回 `AMBIGUOUS_OUTCOME`。
   - `non_idempotent`（如无键 `todo.add`）：禁用自动重试；超时返回 `AMBIGUOUS_OUTCOME`（`retryable: false`），明确提示模型先查状态再决定是否补写。
3. **结构化错误与参数校验**：
   - 使用 `z.object(...).superRefine(...)`（保持顶层 JSON Schema 为 `type: 'object'` 兼容所有网关），缺参在 `safeParse` 阶段即转为 `INVALID_ARGUMENTS`（`retryable: true`）。
   - 内部 `ToolError` 精确区分 `NOT_FOUND`、`UPSTREAM_TRANSIENT`、`PERMISSION_DENIED`、`AMBIGUOUS_OUTCOME` 与不可重试异常。
4. **不可信输出边界**：
   - `search` 与 `read_docs` 标记 `untrustedOutput: true`，由 `ToolExecutor` 自动包裹 `<untrusted_tool_output tool="...">...</untrusted_tool_output>`，CLI 展示层统一剥离该标记。

---

## 5. Memory 召回时机与放置方式

- **冷启动（Turn 1）**：仅在会话首轮（`state.messages.length === 0`）执行一次轻量召回，过滤低分片段（`score >= 0.45`，最多 3 条），并持久化到首轮 `UserStoredMessage.memoryAttachments`。后续轮次与实时引导注入不会改动 Turn 1 消息字节，前缀缓存保持稳定。
- **Turn 2+ 按需拉取**：不再每轮强制召回；模型通过 `memory` 工具自主调用 `search/save/list/remove`。
- **放置位置**：只放在用户消息尾部（`<recalled_memory>`），绝不放进 `system` 提示词头部；提示词显式声明其为低优先级历史数据。

---

## 6. 目录

- 核心源码：[src/](src/)（入口 [src/index.ts](src/index.ts)、Runtime [src/runtime/agent.ts](src/runtime/agent.ts)、上下文引擎 [src/context/engine.ts](src/context/engine.ts)、提示词目录 [src/prompts/catalog.ts](src/prompts/catalog.ts)、工具管线 [src/tools/executor.ts](src/tools/executor.ts)、CLI [src/cli/](src/cli/)）
- 自动化测试：[tests/](tests/)（15 个离线测试套件 / 67 passed + 1 个可选真实 API 冒烟测试 + `tests/bench/` 基准测试）
- 基准与实测结果：[docs/benchmarks.md](docs/benchmarks.md)
- AI 协作与问题解决记录：[docs/ai-workflow-log.md](docs/ai-workflow-log.md)
- 开源协议：[MIT](LICENSE)
