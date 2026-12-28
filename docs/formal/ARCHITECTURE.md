# 形式化测试架构（Formal Testing Architecture）

本文档约定 `mini-agent` 仓库的形式化测试分层、目录、ID 体系、工具链与 CI 策略。
不变量清单与实现断言点的唯一真源是 [`invariant-registry.md`](./invariant-registry.md)。

## 1. 目标与边界

- **目标**：对后端协议/状态机（CAS 会话存储、会话互斥锁、工具幂等执行）与前端交互协议
  （浮层/焦点/退出、轮次流式与队列、会话切换）做模型级验证，并用模型生成 trace 回放真实
  TypeScript 实现（MBT，model-based testing），对纯函数/结构/渲染性质做随机属性测试。
- **不做**：不追求全仓库行为等价证明；不建模真实时间（TTL 过期）、多节点 Redis 适配器、
  LLM 输出质量、pRetry 内部退避时序；前端不证明“页面好不好看”，只证明交互状态不乱、
  异步请求不串台、用户操作不会走进死胡同。

## 2. 三层金字塔

| 层 | 位置 | 用途 | 工具（均为成熟库，不自造轮子） |
|---|---|---|---|
| **L0** 属性/回归测试 | `tests/formal/` | 纯函数与结构不变量：compaction、prefixHash、输出截断、召回打分、幂等存储状态机、调度因果、ABORT/CAS 边界；前端：`interaction.ts` 可辨识联合决策属性、`TurnGate`/`LatestGate` 异步乱序、XState 图路径、Ink 渲染与几何不变量 | `vitest` + `fast-check`（5.0.1）+ `@xstate/graph`（3.0.4）+ `ink-testing-library`（4.0.0） |
| **L1** Quint 模型 + 回放 | `spec/quint/*.qnt` + `tests/refinement/` | 状态机安全不变量与场景 trace：后端 `session_cas`、`session_lock`、`tool_executor`；前端 `ui_interaction`、`ui_turn`、`ui_switch`。模拟用 `quint run --mbt` 生成 trace，`@firfi/quint-connect`（官方 quint-connect 的 TS 实现）驱动真实实现逐步比对状态；`inv_*`/`*Test` 亦可用 Apalache 做有界/符号模型检验 | `@informalsystems/quint`（0.35.1）+ `@firfi/quint-connect`（2.1.1，依赖 `effect` 3.x）；`quint verify` → Apalache（需 JDK 17+） |
| **L2** TLA+ 例外通道 | `spec/tla/`（当前为空） | 仅在需要 liveness/fairness（如最终被唤醒、无饥饿）或 Apalache 不支持所需特性时手写；**同一语义不得在 Quint 与 TLA+ 并行维护两份** | TLC / Apalache |

### 2.1 前端形式化四层（Ink/React 终端 TUI 适配）

前端与后端使用同一套 L0/L1 金字塔，并按“类型层 → 状态机 → 随机属性 → 模型检验”四层落地：

1. **类型层（编译期消灭非法状态）**：`src/cli/state/interaction.ts` 使用可辨识联合
   `OverlayKind`/`FocusState`/`CtrlCDecision`/`EscapeDecision`，所有 `switch` 配 `assertNever`
   穷举；`src/cli/state/turn-gate.ts` 以 `TurnGate` 替代散落的 `abortControllersRef`/`queuedBySessionRef`。
2. **XState 显式状态机 + 图路径测试**：`src/cli/state/interaction-machine.ts` 定义浮层状态机
   （`none/help/inspector/sessions/config/model`，`OPEN` 仅能从 `none` 进入，`CLOSE` 从任意浮层回 `none`），
   `App.tsx` 通过 `useMachine` 驱动；L0 用 `@xstate/graph` 的 `getShortestPaths` 自动生成覆盖全部
   状态的最短事件路径并回放真实 actor。
3. **fast-check 随机交互与异步乱序**：对 `decideCtrlC`/`decideEscape`/`deriveFocus` 随机属性；
   对 `TurnGate` 随机操作序列断言 single-flight/FIFO/abort/steering/过期事件门控；
   对 `LatestGate` 用随机延迟 Promise 模拟旧请求慢回包、新请求快回包，断言 latest-wins。
4. **Quint 伪分布式模型 + MBT**：`ui_turn.qnt` 建模单会话轮次/队列/中止/流式分片乱序；
   `ui_switch.qnt` 建模会话切换 latest-wins；前端不直接建模鼠标/布局，只建模协议状态。
5. **渲染约束（替代 Playwright/axe）**：仓库前端是 Ink TUI，没有 DOM/浏览器，因此用
   `ink-testing-library` 渲染真实组件帧，断言不抛异常、无空白帧、状态切换无旧文本残留、
   选中游标唯一、帧行宽不超过终端列宽（几何不变量）；可访问性由 Ink 组件语义与键盘可达性
   在 L0 决策属性中覆盖，不引入 axe-core。

判断规则：能用 L0 覆盖的纯函数不进模型；协议/并发/幂等状态机进 L1；
L1 表达不了 temporally 性质时才升级到 L2，并在本文件记录原因。

## 3. 目录结构

```
src/cli/state/
  interaction.ts               # 可辨识联合状态/决策（类型层）
  interaction-machine.ts       # XState v5 浮层状态机
  latest-gate.ts               # 会话切换/异步请求 latest-wins 闸门
  turn-gate.ts                 # 轮次 single-flight/FIFO/abort/steering 协议状态
spec/
  quint/
    session_cas.qnt            # 会话存储乐观 CAS
    session_lock.qnt           # SessionLockManager（queue / reject）
    tool_executor.qnt          # keyed 幂等协议 + 非幂等写
    ui_interaction.qnt         # 前端浮层/焦点/退出确认
    ui_turn.qnt                # 前端轮次/流式/队列/中止
    ui_switch.qnt              # 前端会话切换 latest-wins
  tla/                         # 预留：仅 liveness/fairness（当前无文件）
tests/
  formal/                      # L0：vitest + fast-check
    _helpers.ts
    session-cas.model.test.ts
    session-lock.model.test.ts
    aci-executor.model.test.ts
    context-compaction.invariants.test.ts
    memory-and-defects.test.ts
    ui-interaction.invariants.test.ts
    ui-turn-protocol.invariants.test.ts
    ui-switch.invariants.test.ts
    ui-render.invariants.test.ts
  refinement/                  # L1 回放（MBT driver）
    session_cas.mbt.test.ts
    session_lock.mbt.test.ts
    tool_executor.mbt.test.ts
    ui_interaction.mbt.test.ts
    ui_turn.mbt.test.ts
    ui_switch.mbt.test.ts
docs/formal/
  ARCHITECTURE.md              # 本文件
  invariant-registry.md        # 不变量/场景注册表（唯一真源）
scripts/
  check-formal-registry.ts     # 注册表 ↔ spec ↔ vitest 标题 机械校验
  formal-verify.ts             # Apalache 校验编排（nightly / 手动）
.github/workflows/
  ci.yml                       # PR/push：typecheck、build、test、formal 检查
  formal-verify.yml            # nightly + workflow_dispatch：quint verify（JDK 17）
```

## 4. ID 约定与注册表

- ID 格式：`<DOMAIN>-<SHORT>`，当前域：`CAS`（会话 CAS）、`LOCK`（会话锁）、
  `EXEC`（工具执行器）、`CTX`（上下文压缩）、`MEM`（记忆层与缺陷回归 `MEM-D1..D6`）、
  `UI`（前端交互 `UI-U/T/S/R*`）。
- L1 模型内：不变量定义命名为 `inv_<property>`（或 `inv_L2_*` 等带子名），
  场景测试命名为 `run <scenario>Test`（`quint test` 要求 `Test` 后缀）。
- L0 测试标题必须以 `SHORT` 开头或包含带边界的 `SHORT`（如 `A1 + A2：...`、`D5：...`），
  便于检索与机械校验。
- 每条 ID 在 `docs/formal/invariant-registry.md` 登记六列：
  `ID | 语义 | 谓词名（Quint） | 模型文件 | vitest 用例 | 实现断言点`。
- `scripts/check-formal-registry.ts`（`pnpm formal:registry`）强制：
  1. ID 唯一且域前缀合法；
  2. 登记了模型文件的 ID，其谓词名必须是该 `.qnt` 中真实定义的 `inv_*` / `*Test`；
  3. spec 中每个 `inv_*` 与 `*Test` 都必须被注册表收录（双向完整）；
  4. 登记的回放测试文件必须引用对应 spec 文件；
  5. 每条 ID 的 vitest 文件存在，且至少一个 L0 测试标题含该 `SHORT` ID。

## 5. 建模与回放约定（踩坑记录）

- **通用**：`quint typecheck/test/run/verify` 在本仓库默认使用 `--backend typescript`
  （`quint run/test` 默认 rust 后端会尝试从 GitHub 下载 `quint_evaluator`，在受限网络下报 403）。
- **语法约束**：`append` 等内置名不能作 action 名；List 无 `.toSet()`/递归，用 `foldl`；
  `step` 顶层必须是 `any { ... }`（typescript 后端单 body step 的 `actionTaken` 有已知问题）；
  `run` 测试末步断言块需带至少一个状态赋值（如 `x' = x`）以满足 effect 类型；
  局部变量与 `all { ... }` 组合：`nondet h = ...; any { A(h), ... }`。
- **模拟器选优偏差**：`quint run` 的 recorder 对「非错误」trace 按**长度从大到小**保留
  `--n-traces` 条。若模型很快死锁（如句柄用尽），短路径（含 `requestRejected`、`abortQueued` 等）
  会被更长的正常路径挤出。对策：让动作空间在 `--max-steps` 内不会提前耗尽
  （`session_lock` 的 `HANDLES = 0.to(15)`），使所有 trace 达到相同步数上限。
- **MBT 驱动形态**（`@firfi/quint-connect` 的 Simple API）：
  - `init` 的 `nondet`（如 lock 的 `mode`、executor 的 `kind`）通过 picks schema 映射到真实构造参数；
  - 每个模型 action 映射为真实 API 调用（`SessionLockManager.run/abort`、
    `SessionStore.append/loadState`、`ToolExecutor.executeBatch` + 桩工具）；
  - `stateCheck(deserialize, compare)` 每步比较「模型状态投影」与「实现可观测状态」；
  - 驱动只从实现侧可观测结果更新状态（promise settle 顺序、envelope 结果、`store.get`），
    不在驱动里复制模型转移规则；
  - SQLite 初始 `version = 1`、InMemory 初始 `version = 0`，适配器以初始 `version` 为基准归一化；
  - `getState()` 为同步接口：异步存储的驱动在每个 handler 末尾 `await refresh()` 缓存投影快照。
- **时间与并发**：模型把一次调用抽象为一个原子 action；超时用桩工具真实触发 `TOOL_TIMEOUT`；
  MBT 测试给 vitest 60–240s 超时（每次 `quint run` 生成 trace 约 2–5s）。
- **Quint 语法（前端新增）**：集合元素抽取需写 `0.to(8).oneOf()`；Map 新键用 `Map.put`；
  Set 用 `union/exclude/contains`；布尔否定写 `not (cond)` 或 `x == false`，不能写裸 `not x`；
  action 参数不能带类型标注；`step` 顶层用 `nondet rid = ...; any { ... }`。
- **前端 MBT 驱动**：`ui_interaction` 驱动真实 XState actor + `decideCtrlC`/`decideEscape`；
  `ui_turn` 驱动真实 `TurnGate`（`submit/acceptsEvent/abort/steer/finish`）；
  `ui_switch` 驱动真实 `LatestGate`（`issue/isCurrent`）。驱动只读实现可观测状态，
  不复制模型转移规则；`finish*` 动作无参数，作用于当前 active request，避免 pick 与实现
  所有权判断不一致。

## 6. 常用命令

| 命令 | 说明 |
|---|---|
| `pnpm formal:registry` | 校验不变量注册表 ↔ spec ↔ vitest 标题一致性 |
| `pnpm formal:typecheck` | 六个 Quint 模型（后端 3 + 前端 3）`quint typecheck` |
| `pnpm formal:test` | 六个模型内置 `run *Test` 场景（`quint test --backend typescript`） |
| `pnpm formal:run` | 六个模型短模拟 + 安全检查 `inv_*` |
| `pnpm formal:replay` | `vitest run tests/refinement`：六个模型 trace 回放真实实现（MBT） |
| `pnpm formal:l0` | `vitest run tests/formal`：后端 + 前端 L0 属性/渲染测试 |
| `pnpm formal:check` | registry + typecheck + test + run + replay + l0 全部串联（PR 门禁） |
| `pnpm formal:verify` | `quint verify`（Apalache）有界模型检验，需 JDK 17+；本地 JDK 11 不可用，走 nightly/手动 |

## 7. CI 策略

- **PR / push main（`.github/workflows/ci.yml`）**
  - `test` job：`pnpm typecheck` / `pnpm build` / `pnpm test`
    （`tests/**/*.test.ts` 含 L0 与 `tests/refinement/**` 的 MBT 回放）。
  - `formal` job：`pnpm formal:check`（registry + 六份 spec typecheck/test/run + MBT 回放 + 前后端 L0；
    Quint 已锁定在 devDependencies，无需额外 action）。
- **Nightly + 手动（`.github/workflows/formal-verify.yml`）**
  - `schedule`（每日 UTC 18:00）+ `workflow_dispatch`。
  - 安装 Temurin JDK 17（Apalache 0.62.4 需要），运行 `pnpm formal:verify`，
    失败时上传 `.formal-out/*.itf.json` 反例 artifact。
- **本机限制**：当前开发机只有 Java 11，`quint verify` 会因 Apalache 的 JVM 选项失败，
  因此 verify 不在 PR 门禁中，只在 nightly 运行。

## 8. 新增不变量/模型的接入清单

1. 在 `spec/quint/<model>.qnt` 增加 `val inv_*` 或 `run *Test`，并跑通
   `quint typecheck` / `quint test` / `quint run --invariants ...`。
2. 若涉及真实实现，在 `tests/refinement/<model>.mbt.test.ts` 增加 action handler 与状态投影；
   保持驱动与模型解耦（驱动只读实现可观测状态）。
3. 在 `invariant-registry.md` 登记 ID（六列），并在 L0 测试标题写入 `SHORT` ID（如适用）。
4. 运行 `pnpm formal:check` 与全量 `pnpm test`。
5. 若新增 Quint 文件，同步更新 `package.json` 的 `formal:*` 脚本与 `formal:verify` 编排脚本。
