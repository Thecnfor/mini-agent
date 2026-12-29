# mini-agent

[![CI](https://github.com/Thecnfor/mini-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/Thecnfor/mini-agent/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.13-3c873a?style=flat-square)](package.json)
[![TypeScript](https://img.shields.io/badge/typescript-strict-3178c6?style=flat-square)](tsconfig.json)
[![Storage](https://img.shields.io/badge/sqlite-WAL%20%2B%20FTS5-0f80cc?style=flat-square)](src/storage/sqlite.ts)
[![License: MIT](https://img.shields.io/badge/license-MIT-64748b?style=flat-square)](LICENSE)

从零构建的轻量级 TypeScript Agent Harness 与终端工作台，不依赖 LangGraph、OpenHands 等现成 Agent 框架。核心 Runtime 循环、面向 Prefix KV-Cache 的上下文引擎、因果批处理工具管线、多会话乐观锁存储及全链路 Trace 均由仓库独立实现；HTTP 传输、Schema 校验、数学 AST、Token 估算与终端渲染则直接复用成熟基础库，零 C++ 原生编译依赖。

既可作为开箱即用的多窗口终端 Agent 运行（`pnpm cli`），也可通过 [`src/index.ts`](src/index.ts) 作为可嵌入的 TypeScript SDK 接入自定义业务工具与持久化层。

| 真实百轮缓存命中率 (`deepseek-chat`) | 10 会话并发吞吐 | 500k 上下文长程收敛 | 离线回归测试 |
| :---: | :---: | :---: | :---: |
| **97.97%** (`1.81M` prompt tokens) | **11.51 turn/s**（会话隔离 10/10） | **1,000 轮 / 22 次压缩**（0 结构错误） | **15 Suites / 66 Passed**（零 Key） |

---

## 终端交互工作台 (Ink 8 + React 19)

常规对话态默认关闭终端鼠标捕获，完整保留宿主终端的原生滚轮回溯与拖选复制；切换至会话总览（`/sessions`）或四页调试仪表盘（`Ctrl+O`）时自动接管悬停与点击交互。

```text
╭─ mini-agent ─────────────────────────────────────────────────────────────────────────────╮
│ ● research-win  ████░░░░  14.2k/64k · 缓存 98% · 待办 2 · ⠋ 1 后台   ← 会话 · Ctrl+O 仪表盘 │
├──────────────────────────────────────────────────────────────────────────────────────────┤
│ › 对比 docs/benchmarks.md 两轮压测的延迟变化，把待办里的压测复盘标为完成                   │
│                                                                                          │
│ ▾ 思考链 (1.1s · Ctrl+T 收起)                                                             │
│   先分页读取 docs/benchmarks.md 提取 p50/p99 变化，再列出并勾选对应待办项。                 │
│                                                                                          │
│ ✦ read_docs({ action: "read", path: "docs/benchmarks.md" })            ✓ 4ms             │
│ ✦ todo({ action: "list" })                                             ✓ 1ms             │
│ ✦ todo({ action: "complete", id: "td_3f9a" })                          ✓ 2ms             │
│                                                                                          │
│ 12-27 串行百轮 p50 由 1,059ms 降至 978ms（-7.6%），p99 由 2,417ms 降至 2,149ms...         │
├──────────────────────────────────────────────────────────────────────────────────────────┤
│ [1 上下文]  2 工具 (6)   3 链路 (8 spans)   4 记忆 (FTS5)                  Esc 关闭面板    │
│ prefixHash: 9c4e1a8b (stable) · 水位线: 35% ──●────── 75% · mask_checkpoint: 0           │
╰──────────────────────────────────────────────────────────────────────────────────────────╯
```

---

## 快速上手

环境要求：**Node.js >= 22.13.0**（使用内置 `node:sqlite`，22.13 起无需实验 flag）与 `pnpm`。

### 1. 运行交互式 CLI

```bash
pnpm install
pnpm cli
```

首次启动若未检测到 `LLM_API_KEY` 且本地尚无配置文件，会自动进入交互式配置向导：

- **多配置加密落盘**：支持并存多套 Profile（DeepSeek、OpenAI 及任意 OpenAI 兼容网关），通过 `/config` 增删切换，`/model` 在线探测可用模型。切换前由 `swapBundle` 先中止旧锁上的活跃轮次，防止并发写坏会话状态。
- **防静默覆盖**：配置经 `conf` 加密保存在 `./data/config.enc.json`（权限 `0600`，`data/` 已纳入 `.gitignore`）。密钥由本机主机名、用户名与路径派生，用于防止本地明文落盘与误提交；若已有加密文件损坏或解密失败，启动时直接抛错退出，绝不静默清空历史配置。
- **环境变量覆盖**：单次运行可通过 `LLM_API_KEY`、`LLM_BASE_URL`、`LLM_MODEL` 临时覆盖本地 Profile。

<details>
<summary><b>终端快捷键与斜杠命令速查</b></summary>

| 输入 / 快捷键 | 行为说明 |
| :--- | :--- |
| `←`（空输入）/ `Ctrl+S` / `/sessions` | 打开会话总览（按运行中 / 待输入 / 已完成分组，支持新建、重命名、级联删除） |
| `Alt+1~9` / `Tab`（空输入） | 在多个独立会话窗口间快速切换 |
| `Ctrl+O` / `/inspect` | 打开四页调试仪表盘（`1:上下文` / `2:工具` / `3:链路` / `4:记忆`） |
| `Enter`（模型生成中） | **轮中实时引导（Steering）**：在当前工具步安全边界注入补充指令，不破坏历史前缀 |
| `Ctrl+L` / `/todos` | 查看当前窗口待办列表 |
| `/memory` | 直达记忆面板，检索或管理 SQLite FTS5 长期记忆 |
| `/compact` | 手动触发两阶段检查点上下文压缩 |
| `/model` · `/config` | 探测切换远端模型 / 管理多套加密 Profile |
| `Ctrl+T` | 展开或折叠模型 `<think>` / `reasoning_content` 推理过程 |
| `1` / `2` / `3`（空窗口） | 一键填入预置多工具联动示例 |
| `/clear` · `Esc` · `Ctrl+C ×2` | 清屏（保留持久化记录） / 中断当前轮次或关闭浮层 / 确认退出 |

</details>

### 2. 作为 TypeScript SDK 嵌入

`src/` 下所有核心组件均通过 [`src/index.ts`](src/index.ts) 导出，不绑定终端 UI，可直接嵌入后端服务或自动化脚本：

```ts
import { z } from 'zod';
import {
  AgentRuntime,
  OpenAICompatibleProvider,
  ToolRegistry,
  calculatorTool,
  createSqliteStores,
} from './src/index.js';

const stores = createSqliteStores('./data');

const registry = new ToolRegistry()
  .register(calculatorTool)
  .register({
    name: 'lookup_release',
    description: 'Query release tag metadata by service name.',
    inputSchema: z.object({ service: z.string().min(1) }),
    sideEffect: 'read',
    idempotency: 'natural',
    async execute({ service }) {
      return { data: { service, tag: 'v2026.12' }, text: `${service}: v2026.12` };
    },
  });

const agent = new AgentRuntime({
  llmProvider: new OpenAICompatibleProvider({
    apiKey: process.env.LLM_API_KEY!,
    baseURL: process.env.LLM_BASE_URL ?? 'https://api.deepseek.com/v1',
    model: process.env.LLM_MODEL ?? 'deepseek-chat',
  }),
  toolRegistry: registry,
  sessionStore: stores.sessionStore,
  idempotencyStore: stores.idempotencyStore,
  memoryProvider: stores.memoryStore,
  traceSink: stores.traceStore,
});

const turn = await agent.runTurn({
  userId: 'usr_demo',
  sessionId: 'sess_01',
  input: '查一下 core-api 的发布版本，再算 (128 * 32) / 1.6',
  onEvent: (ev) => {
    if (ev.type === 'content_delta') process.stdout.write(ev.delta);
  },
});

console.log('\nsteps:', turn.steps, 'status:', turn.status);
stores.close();
```

---

## 内置 ACI 工具集

仓库 `src/` 不含任何 MockProvider 或硬编码密钥；配置单个 `LLM_API_KEY` 即可驱动全部 8 个内置工具：

| 工具名 | 副作用 / 幂等分级 | 实现机制与安全边界 |
| :--- | :--- | :--- |
| `search` | `read` · `natural` | DeepSeek 环境复用同一 Key 调 `/v1/tools/search`，异常时自动降级 DuckDuckGo HTML → Wikipedia；返回文本强制包裹 `<untrusted_tool_output>` 隔离边界。 |
| `weather` | `read` · `natural` | 接入免 Key Open-Meteo Geocoding + Forecast API；精确区分业务态 `NOT_FOUND` 与可自动退避重试的 `UPSTREAM_TRANSIENT`。 |
| `calculator` | `read` · `natural` | `mathjs` 解析后经 AST 节点、函数与符号三级白名单求值；保留安全整数精度，规避 `toPrecision(12)` 大数截断。 |
| `todo` | `read / write` · 按动作分级 | 单工具聚合 `add/list/complete/remove`，经 `superRefine` 校验参数：`list` 可并发只读，`complete/remove` 自然幂等，`add` 支持 `idempotencyKey` 去重。 |
| `memory` | `read / write` · `natural / keyed` | 支持跨会话 `search/save/list/remove`，基于 SQLite FTS5 `bm25()` 检索；写入侧正则拦截 API Key/Token 等敏感凭据，以语义哈希键防重复写入。 |
| `read_docs` | `read` · `natural` | 受控读取白名单文档（默认 `README.md` 与 `docs/`），支持目录列举、全文检索与行号分页；使用 `realpath` 阻断路径穿越、软链逃逸及 `.env` / `data/` 访问，输出同样包裹不可信边界。 |
| `read_tool_output` | `read` · `natural` | 读取被截断工具输出对应的完整 artifact，支持 `offset/limit` 按行分页与 `query` 子串检索。 |
| `run_tools` | `write` · `non_idempotent` | QuickJS 隔离 Code Mode 沙箱，以同步 `tools.<name>()` 组合调用已注册工具；保留参数校验、超时与幂等语义，只返回最终结果。 |

---

## 系统架构

```mermaid
flowchart LR
    subgraph Entry["交互与接入层"]
        CLI["Ink 8 TUI (App.tsx + hooks)"]
        SDK["SDK Caller (src/index.ts)"]
    end

    subgraph Core["Agent 核心控制面"]
        RT["AgentRuntime (agent.ts)"]
        Runner["TurnRunner + CircuitBreaker"]
        Lock["SessionLockManager (字典序防死锁)"]
        Ctx["ContextEngine + Compactor"]
        Prompts["PromptCatalog (v2026.1 冻结 XML)"]
    end

    subgraph ACI["工具调度与 LLM 传输"]
        LLM["OpenAICompatibleProvider (SSE / Think 拆分)"]
        Exec["ToolExecutor (屏障分段并发 / 超时重试)"]
        Reg["ToolRegistry (字典序冻结 Schema)"]
    end

    subgraph Storage["单文件持久化 (node:sqlite WAL)"]
        DB[("data/mini-agent.db\nsessions CAS · memories FTS5\nidempotency_keys · trace_spans")]
    end

    CLI --> RT
    SDK --> RT
    RT --> Lock --> Runner
    Runner --> Ctx --> Prompts
    Runner --> LLM
    Runner --> Exec --> Reg
    Runner --> DB
    Exec --> DB
```

各子系统的代码边界保持单向依赖，`src/runtime/agent.ts` 仅作为薄门面编排底层模块：

| 模块路径 | 核心职责与工程设计 |
| :--- | :--- |
| [`src/prompts/catalog.ts`](src/prompts/catalog.ts) | 唯一版本化提示词源（`PROMPT_CATALOG_VERSION = '2026.1'`），管理静态系统提示词、结构化 XML 压缩交接模板、区分 `max_steps` 与 `circuit_breaker` 的收尾提示词及 `<untrusted_tool_output>` 封装。 |
| [`src/context/`](src/context/) | `ContextEngine`、`compactor.ts`、`builder.ts` 与 `model-limits.ts`：负责前缀指纹 `prefixHash` 计算、Append-Only 消息构建、动态水位线防抖与两阶段检查点压缩。 |
| [`src/runtime/`](src/runtime/) | `agent.ts` 薄门面、`turn-runner.ts` 单轮状态机、`circuit-breaker.ts` 连续同错熔断器与 `todo-access.ts` 会话待办视图。 |
| [`src/tools/`](src/tools/) | `ToolRegistry.freeze()` 确定性 Schema 冻结、`ToolExecutor` 读写屏障并发调度、`p-timeout` + `AbortSignal.any` 超时控制、`p-retry` 抖动重试及 `IdempotencyStore` 台账接缝。 |
| [`src/llm/`](src/llm/) | `OpenAICompatibleProvider` 流式 SSE 解析、跨分片 `<think>` 标签流式切分、同轮 `reasoning_content` 自动保留，以及 `stream_options` / `tool_choice: 'none'` 的 400 记忆化降级。 |
| [`src/storage/`](src/storage/) · [`src/session/`](src/session/) · [`src/trace/`](src/trace/) | 单库 `data/mini-agent.db`（WAL、`busy_timeout=5000`、`SAVEPOINT` 嵌套事务），提供 `UPDATE ... WHERE version=?` 原子 CAS 会话写、中文 bigram + 英文 FTS5 记忆索引及 `(user_id, session_id)` 隔离的 Trace 瀑布流。 |
| [`src/cli/`](src/cli/) | Ink 8 终端界面，通过 `useAgentController` 与 `useSlashCommands` 管理多窗口后台并发、配置热切换锁清理与四页实时诊断面板。 |

---

## 上下文工程与 Prefix KV-Cache

多轮 Agent 的延迟与成本瓶颈通常不在工具本身，而在每轮隐性改写历史前缀引发的 KV-Cache 全量重算。`mini-agent` 将**前缀字节级不可变**作为首要架构约束：

```mermaid
flowchart LR
    subgraph Frozen["静态冻结前缀 (跨轮次 0 字节漂移)"]
        S1["System Prompt\n(无时间戳 / 无待办 / 无动态记忆)"] --> S2["Sorted Tool Schemas\n(ToolRegistry.freeze)"]
    end

    subgraph Checkpoint["检查点锚定区 (仅压缩时原子演进)"]
        C1["Compaction Summary (可选)\n+ Mask Checkpoint IDs"]
    end

    subgraph Stream["Append-Only 会话消息流"]
        M1["Turn 1 User\n+ 持久化 <recalled_memory>"] --> M2["Turn 2..N Messages\n(跨轮剥离旧 reasoning_content)"]
    end

    Frozen --> Checkpoint --> Stream
```

围绕这一布局，上下文引擎做了四项针对性收敛：

- **消除三处常见隐性击穿**：`DEFAULT_SYSTEM_PROMPT` 完全静态化；工具 Schema 按名称字典序排序冻结；正常对话轮次绝不执行滑动窗口式的旧输出原地改写。当步数触达 `maxStepsPerTurn` 或连续 3 次同类错误触发熔断收尾时，请求仍**保留完整冻结的 `tools` 列表**并改传 `toolChoice: 'none'`（仅对不支持该字段返回 HTTP 400 的网关做一次性记忆化降级），避免最后一跳丢失全部前缀缓存。
- **两阶段检查点压缩（高水位 75% → 低水位 35%）**：按 `dynamicBudget = budget - fixedTokens` 扣除固定前缀开销计算有效水位，防止小窗口配置下陷入“每轮压缩仍高于低水位”的死循环。超限时先执行 **Phase A（零 LLM 观测掩码检查点）**，将旧轮次超大工具输出的消息 ID 写入持久态 `mask_checkpoint`；若 Token 已降至低水位以下即刻收口。仍超限时再进入 **Phase B（结构化 XML 摘要检查点）**，按完整 Turn 边界切分（自动跳过崩溃恢复生成的内存态 `syn_*` 合成消息锚点），生成含 `<user_goals>`、`<verified_facts_and_decisions>`、`<tool_findings>`、`<active_todos>`、`<open_constraints>` 的交接摘要并校验未完成待办 ID；若摘要 LLM 异常则回退确定性规则摘要。
- **推理链同轮保留、跨轮剥离（`retainReasoningInTurn: 'auto'`）**：针对 DeepSeek-R1 等推理模型，同一用户轮次内的多步工具循环完整回传 `reasoning_content` 以维持推理连贯性；进入下一用户轮次后自动剥离历史推理字段，兼顾协议兼容与上下文信噪比。
- **双协议缓存可观测性**：Provider 层同时采集 OpenAI 标准 `usage.prompt_tokens_details.cached_tokens` 与 DeepSeek 顶层 `usage.prompt_cache_hit_tokens`，连同稳定的 `prefixHash` 实时呈现在终端状态栏与调试面板中。

### Memory 召回时机与放置策略

长期记忆若按传统做法每轮检索并拼入 `system` 提示词，每一次记忆命中变化都会直接击穿整段历史 KV-Cache。仓库采用**“首轮冷启动锚定 + 后续按需工具拉取 + 用户尾置隔离”**策略：

1. **Turn 1 冷启动单次召回**：仅在新会话首轮（`state.messages.length === 0`）触发一次轻量 FTS5 检索，截取 `score >= 0.45` 的前 3 条高置信片段，直接持久化写入首条 `UserStoredMessage.memoryAttachments`。此后无论追加多少轮对话或轮中 Steering 引导，Turn 1 的序列化字节永远不会改变。
2. **Turn 2+ 模型自主按需检索**：从第二轮起不再每轮隐式注入记忆，改由模型根据上下文需要主动调用 `memory` 工具（`search / save / list / remove`），既避免无关记忆污染当前话题，也杜绝动态文本篡改历史消息。
3. **尾部低优先级放置**：冷启动召回片段仅以 `<recalled_memory>` XML 块附加在首轮 `user` 消息尾部，严禁放入 `system` 提示词；系统提示词显式声明该标签仅为低优先级历史参考，当与用户当前指令冲突时一律以当前指令为准。

---

## 因果批处理与三级幂等 (ACI)

当模型在单次响应中并行发出多个工具调用，或外部网络发生超时抖动时，`ToolExecutor` 从调度序、幂等语义与参数边界三层保护状态一致性：

- **屏障分段因果调度（`executeBatch`）**：不采用“将所有读操作提前并发”的激进重排，而是按工具调用声明顺序扫描 `classifyCall(input)`：连续的 `read` 调用归入同一并发批次，一旦遇到 `write` 调用或参数校验失败即作为**串行屏障**单独执行。这样当模型同批发出 `[todo.add("写压测报告"), todo.list()]` 时，`todo.list` 必然观察到 `todo.add` 落盘后的最新快照。
- **三级幂等与保守超时语义**：
  - `natural`（如 `calculator`、`weather`、`search`、`read_docs`、`todo.list/complete/remove`）：仅在捕获 `TOOL_TIMEOUT` 或 `UPSTREAM_TRANSIENT` 时按 `p-retry` 执行有界抖动重试（默认 1 次）。
  - `keyed`（如携带 `idempotencyKey` 的 `todo.add`、`memory.save`）：执行前经 `IdempotencyStore.claim()` 抢占持久化或内存 TTL 台账；已提交键直接回放缓存结果并标记 `replayed: true`。若写操作遭遇明确未落盘的 `UPSTREAM_TRANSIENT` 可安全重试，但若遭遇结果未知的 `TOOL_TIMEOUT` 则保留 `in_progress` 锁并返回 `AMBIGUOUS_OUTCOME (retryable: false)`，防止模型误换新键造成重复写入。
  - `non_idempotent`（如未提供幂等键的 `todo.add`）：完全禁止自动重试；超时一律返回 `AMBIGUOUS_OUTCOME (retryable: false)`，引导模型先调用只读查询核实状态，再决定是否补写。
- **网关兼容 Schema 与防注入封装**：全部工具统一采用 `z.object(...).superRefine(...)` 定义，保证导出的顶层 JSON Schema 恒为标准 `type: 'object'`（规避部分网关对顶层 `oneOf / discriminatedUnion` 的 400 拒单），多动作工具通过 `.meta({ examples })` 暴露典型调用，缺参在本地 `safeParse` 阶段即转为带修复提示的 `INVALID_ARGUMENTS (retryable: true)`。标记 `untrustedOutput: true` 的外部输入（`search`、`read_docs`、`read_tool_output`）由执行器统一包裹 `<untrusted_tool_output>`，CLI 渲染层再自动剥离标签以保持界面干净。
- **Native ACI observation 与 TTL-aware 裁剪**：模型只看到精简的 observation 文本：错误以 `ERROR[code]` + `retryable` + `hint` 呈现，截断结果附带明确的 `[ACI next] read_tool_output(...)` 下一步，artifact 指针会随 `ToolStoredMessage` 持久化，历史输出被掩码后仍可按需回读。上下文压缩默认带 5 分钟 `cacheTtlMs` 保护：距上次模型活动仍在 TTL 内时推迟掩码/压缩以保住 KV-Cache 前缀，仅当逼近 92% 上下文硬上限或显式强制压缩时才提前执行。

---

## 实测基准与质量校验

日常开发校验全部支持离线零 Key 执行；压测套件独立隔离在 `tests/bench/`（通过 `vitest.bench.config.ts` 驱动），不会拖慢常规单测：

```bash
pnpm typecheck          # TypeScript 严格模式静态检查 (tsc --noEmit)
pnpm build              # 编译产物输出至 dist/
pnpm test               # 运行 15 个离线测试套件（无需 API Key）

# 可选：真实 LLM 接口冒烟与压力基准
RUN_LIVE_LLM_TESTS=1 LLM_API_KEY=your_key pnpm test
pnpm bench:scale        # 确定性 10,000 轮 / 500k 上下文基准（零 API 消耗）
pnpm bench:live         # 真实网关：100 轮串行 + 10 会话 × 10 轮并发
```

以下为基于 `deepseek-chat` 与 SQLite WAL 持久化（Schema v2）的实测摘要，完整分位延迟与历史基线对比见 [`docs/benchmarks.md`](docs/benchmarks.md)：

| 基准场景 | 规模与配置 | 吞吐 / 墙钟耗时 | Turn 延迟 (p50 / p95 / p99) | 关键正确性与资源指标 |
| :--- | :--- | :--- | :--- | :--- |
| **真实 API 串行长会话** | 100 轮 · 150 次 LLM · 50 次工具 | `0.99 turn/s` (101.0s) | `978 / 1,683 / 2,149 ms` | **Prefix Cache 命中率 97.97%** · 0 工具失败 · 重载一致 |
| **真实 API 多会话并发** | 10 会话 × 10 轮 (共 100 轮) | `11.51 turn/s` (8.7s) | `558 / 1,522 / 1,718 ms` | **Prefix Cache 命中率 92.40%** · 会话与待办隔离 **10/10** |
| **确定性超长上下文压测** | 1,000 轮校准 · 500k token 预算 | `14.18 turn/s` (70.5s) | `60.1 / 67.9 / 941.7 ms` | 触发 **22 次压缩** · 峰值 `489,401` tokens · DB `8.86 MB` |

---

## 目录结构与工程文档

- **核心源码**：[`src/`](src/)
  - 对外 SDK 导出入口：[`src/index.ts`](src/index.ts)
  - Runtime 与单轮状态机：[`src/runtime/agent.ts`](src/runtime/agent.ts) · [`src/runtime/turn-runner.ts`](src/runtime/turn-runner.ts)
  - 上下文引擎与检查点压缩：[`src/context/engine.ts`](src/context/engine.ts) · [`src/context/compactor.ts`](src/context/compactor.ts)
  - 版本化提示词目录：[`src/prompts/catalog.ts`](src/prompts/catalog.ts)
  - 工具屏障调度与幂等台账：[`src/tools/executor.ts`](src/tools/executor.ts) · [`src/tools/idempotency.ts`](src/tools/idempotency.ts)
  - SQLite WAL 存储与 FTS5 检索：[`src/storage/sqlite.ts`](src/storage/sqlite.ts) · [`src/context/sqlite-memory.ts`](src/context/sqlite-memory.ts)
  - Ink 8 终端工作台：[`src/cli/App.tsx`](src/cli/App.tsx) · [`src/cli/components/InspectorDeck.tsx`](src/cli/components/InspectorDeck.tsx)
- **测试与基准**：[`tests/`](tests/)（15 个离线测试套件 + 可选真实 API 冒烟测试 + [`tests/bench/`](tests/bench/) 规模与并发基准）
- **工程文档**：
  - 压测方法与实测数据报告：[`docs/benchmarks.md`](docs/benchmarks.md)
  - AI Prompt 与问题解决记录：[`docs/ai-prompt-and-problem-solving.md`](docs/ai-prompt-and-problem-solving.md)
  - 架构设计题作答（第 7 题：硬件主板语音流接入与 ASR 会话）：[`架构设计题-第七题.md`](架构设计题-第七题.md)
  - 开发规范速查：[`CLAUDE.md`](CLAUDE.md)
- **开源协议**：[MIT License](LICENSE)
