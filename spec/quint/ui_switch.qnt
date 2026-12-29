/**
 * 前端会话切换：latest-wins（旧请求慢回包不覆盖新会话）的 Quint 模型
 *
 * 对应实现：src/cli/state/latest-gate.ts（LatestGate，useAgentController 的
 *            switchSession / refreshInspectionData / openSessionHub 实际使用）
 *
 * 抽象：
 *   - startSwitch(target) 递增令牌并登记 pending[token] = target（异步操作发起）。
 *   - completeLatest(tok) 只有当 tok == 最新已发放令牌时才允许落地 current' = target。
 *   - completeStale(tok)  旧令牌完成时必须被忽略（current / lastCommittedToken 不变）。
 *
 * 不变量/场景（见 docs/formal/invariant-registry.md）：
 *   inv_S1_current_from_committed_token  current 永远来自最后一次被接受提交的令牌目标
 *   inv_S2_latest_settled_wins           最新令牌一旦完成，current 必指向它的目标
 *   latestWinsTest                       并发两次切换，旧回包忽略、最新回包生效
 *   staleAfterLatestTest                 最新结果落地后迟到的旧回包不能覆盖
 *   staleBeforeLatestTest                旧回包先到也不能让 current 指向旧目标
 */
module ui_switch_core {
  /// SESSIONS/MAX_TOKEN 由实例化方给出：安全模型保持原边界，TLC 活性模型用小边界。
  const SESSIONS: Set[int]
  const MAX_TOKEN: int

  pure val TOKENS = 0.to(MAX_TOKEN)

  var nextToken: int
  var current: int
  var lastCommittedToken: int
  var pending: Set[int]
  var targets: int -> int
  var acceptedCompletions: int
  var staleCompletions: int

  action init = all {
    nextToken' = 0,
    current' = 0,
    lastCommittedToken' = 0,
    pending' = Set(),
    targets' = Map(),
    acceptedCompletions' = 0,
    staleCompletions' = 0,
  }

  action startSwitch(target) = all {
    SESSIONS.contains(target),
    nextToken < MAX_TOKEN,
    nextToken' = nextToken + 1,
    current' = current,
    lastCommittedToken' = lastCommittedToken,
    pending' = pending.union(Set(nextToken + 1)),
    targets' = targets.put(nextToken + 1, target),
    acceptedCompletions' = acceptedCompletions,
    staleCompletions' = staleCompletions,
  }

  action completeLatest(tok) = all {
    pending.contains(tok),
    tok == nextToken,
    nextToken' = nextToken,
    current' = targets.get(tok),
    lastCommittedToken' = tok,
    pending' = pending.exclude(Set(tok)),
    targets' = targets,
    acceptedCompletions' = acceptedCompletions + 1,
    staleCompletions' = staleCompletions,
  }

  action completeStale(tok) = all {
    pending.contains(tok),
    tok != nextToken,
    nextToken' = nextToken,
    current' = current,
    lastCommittedToken' = lastCommittedToken,
    pending' = pending.exclude(Set(tok)),
    targets' = targets,
    acceptedCompletions' = acceptedCompletions,
    staleCompletions' = staleCompletions + 1,
  }

  action stepCore = {
    nondet target = SESSIONS.oneOf()
    nondet tok = TOKENS.oneOf()
    any {
      startSwitch(target),
      completeLatest(tok),
      completeStale(tok),
    }
  }

  val inv_S1_current_from_committed_token =
    if (lastCommittedToken > 0) current == targets.get(lastCommittedToken) else current == 0

  val inv_S2_latest_settled_wins =
    if (nextToken > 0 and pending.contains(nextToken) == false)
      lastCommittedToken == nextToken
    else
      true


  /// 完成动作的联合抽象：latest 与 stale 回包的收尾（活性公平性约束对象）
  action complete = {
    nondet tok = TOKENS.oneOf()
    any {
      completeLatest(tok),
      completeStale(tok),
    }
  }
}

module ui_switch {
  import ui_switch_core(SESSIONS = Set(1, 2, 3), MAX_TOKEN = 8).*

  action step = stepCore

  run latestWinsTest = init
    .then(startSwitch(1))
    .then(startSwitch(2))
    .then(completeStale(1))
    .then(all {
      assert(pending == Set(2)),
      assert(current == 0),
      assert(lastCommittedToken == 0),
      assert(staleCompletions == 1),
      nextToken' = nextToken,
      current' = current,
      lastCommittedToken' = lastCommittedToken,
      pending' = pending,
      targets' = targets,
      acceptedCompletions' = acceptedCompletions,
      staleCompletions' = staleCompletions,
    })
    .then(completeLatest(2))
    .then(all {
      assert(pending == Set()),
      assert(current == 2),
      assert(lastCommittedToken == 2),
      assert(acceptedCompletions == 1),
      nextToken' = nextToken,
      current' = current,
      lastCommittedToken' = lastCommittedToken,
      pending' = pending,
      targets' = targets,
      acceptedCompletions' = acceptedCompletions,
      staleCompletions' = staleCompletions,
    })

  run staleAfterLatestTest = init
    .then(startSwitch(1))
    .then(startSwitch(2))
    .then(completeLatest(2))
    .then(completeStale(1))
    .then(all {
      assert(current == 2),
      assert(lastCommittedToken == 2),
      assert(staleCompletions == 1),
      assert(pending == Set()),
      nextToken' = nextToken,
      current' = current,
      lastCommittedToken' = lastCommittedToken,
      pending' = pending,
      targets' = targets,
      acceptedCompletions' = acceptedCompletions,
      staleCompletions' = staleCompletions,
    })

  run staleBeforeLatestTest = init
    .then(startSwitch(1))
    .then(startSwitch(2))
    .then(startSwitch(3))
    .then(completeStale(2))
    .then(completeStale(1))
    .then(all {
      assert(current == 0),
      assert(lastCommittedToken == 0),
      assert(pending == Set(3)),
      assert(staleCompletions == 2),
      nextToken' = nextToken,
      current' = current,
      lastCommittedToken' = lastCommittedToken,
      pending' = pending,
      targets' = targets,
      acceptedCompletions' = acceptedCompletions,
      staleCompletions' = staleCompletions,
    })
    .then(completeLatest(3))
    .then(all {
      assert(current == 3),
      assert(lastCommittedToken == 3),
      assert(acceptedCompletions == 1),
      nextToken' = nextToken,
      current' = current,
      lastCommittedToken' = lastCommittedToken,
      pending' = pending,
      targets' = targets,
      acceptedCompletions' = acceptedCompletions,
      staleCompletions' = staleCompletions,
    })
}


/**
 * 活性（liveness / fairness）：quint verify --backend tlc 编译为 TLA+ 后由 TLC 检查。
 *
 * SWITCH-LIV1：
 *   (a) 在 WF_vars(complete) 下，每个已发放 token 最终离开 pending（latest 或 stale 回包均算完成）；
 *   (b) 在 WF_vars(complete) 下，最新的待完成 token 最终被提交（lastCommittedToken == nextToken）。
 * 小边界：2 个会话、最多 2 次切换；stutter 避免终态被 -deadlock 误判。
 */
module ui_switch_liveness {
  import ui_switch_core(SESSIONS = Set(1, 2), MAX_TOKEN = 2).*

  val vars = (nextToken, current, lastCommittedToken, pending, targets, acceptedCompletions, staleCompletions)

  action stutter = all {
    nextToken' = nextToken,
    current' = current,
    lastCommittedToken' = lastCommittedToken,
    pending' = pending,
    targets' = targets,
    acceptedCompletions' = acceptedCompletions,
    staleCompletions' = staleCompletions,
  }

  action step = any {
    stepCore,
    stutter,
  }

  temporal live_S1 =
    complete.weakFair(vars) implies
      (TOKENS.forall(t =>
         (pending.contains(t)) leadsTo (pending.contains(t) == false)
       )
       and
       ((nextToken > 0 and pending.contains(nextToken)) leadsTo
          (lastCommittedToken == nextToken)))
}
