/**
 * 前端轮次/流式协议：单会话 single-flight + FIFO 队列 + 请求身份 + Abort 的 Quint 模型
 *
 * 对应实现：src/cli/state/turn-gate.ts（TurnGate，App 的 useAgentController 实际使用）
 *
 * 抽象：
 *   - 每个提交的 prompt 以递增整数标识（nextPrompt）。
 *   - activeId == 0 为空闲；否则 activeId 为当前独占请求号（nextReqId 单调递增）。
 *   - 忙时提交只入队；正常/中止收尾时按 FIFO 从队首自动启动下一条并分配新请求号。
 *   - abort 立即置 abortedActive（此后事件不再被接受）并丢弃队列到 dropped；收尾后仍会
 *     启动在 abort 之后新提交的排队项（不把 abort 后的用户输入困在队列里）。
 *   - steering 把当前队列整体注入当前轮次（steered）。
 *   - delta(rid) 仅当 rid 是当前且未中止请求才被接受；其余一律 staleDelta 不改变任何 UI 状态。
 *
 * 不变量/场景（见 docs/formal/invariant-registry.md）：
 *   inv_T1_single_inflight        单在飞 + liveOwner 始终指向当前请求（空闲时为 0）
 *   inv_T2_fifo_started           启动顺序严格递增（FIFO，无插队/重复）
 *   inv_T3_started_accounting     started == completed + abortedPrompts + 当前 activePrompt
 *   inv_T4_prompt_accounting      每个提交的 prompt 恰好落入 queue/steered/started/dropped 之一
 *   inv_T5_dropped_never_revived  abort 丢弃的旧队列项不会复活（仍会被新的提交安全入队）
 *   inv_T6_stale_never_applied    陈旧/中止后的事件从未被应用（appliedStale == 0）
 *   doubleSubmitQueuesTest        连点提交不并发：第二条只入队
 *   staleChunkIgnoredTest         旧请求/中止请求的慢回包不串台
 *   abortDropsQueueAndLateChunkTest  abort 丢弃旧队列且后续事件不再接受
 *   abortThenSubmitWhileSettlingTest abort 收尾前的新提交仍会在收尾后启动
 *   fifoDrainTest                 队列按 FIFO 逐个自动排空
 *   steeringTest                  引导消息按 FIFO 注入当前轮次
 */
module ui_turn_core {
  /// 有限边界由实例化方给出：安全/MBT 实例保持足够大，TLC 活性实例用小边界。
  const MAX_PROMPTS: int
  const MAX_EVENTS: int

  pure def members(xs: List[int]): Set[int] =
    xs.foldl(Set(), (acc, x) => acc.union(Set(x)))

  pure def strictlyAscending(xs: List[int]): bool =
    xs.foldl({ ok: true, last: 0 }, (acc, x) => { ok: acc.ok and x > acc.last, last: x }).ok

  var nextReqId: int
  var nextPrompt: int
  var activeId: int
  var activePrompt: int
  var abortedActive: bool
  var queue: List[int]
  var started: List[int]
  var completed: List[int]
  var abortedPrompts: List[int]
  var steered: List[int]
  var dropped: List[int]
  var submitted: List[int]
  var liveOwner: int
  var acceptedEvents: int
  var staleAttempts: int
  var appliedStale: int

  action init = all {
    nextReqId' = 0,
    nextPrompt' = 0,
    activeId' = 0,
    activePrompt' = 0,
    abortedActive' = false,
    queue' = [],
    started' = [],
    completed' = [],
    abortedPrompts' = [],
    steered' = [],
    dropped' = [],
    submitted' = [],
    liveOwner' = 0,
    acceptedEvents' = 0,
    staleAttempts' = 0,
    appliedStale' = 0,
  }

  action submitIdle = all {
    activeId == 0,
    nextPrompt < MAX_PROMPTS,
    nextReqId' = nextReqId + 1,
    nextPrompt' = nextPrompt + 1,
    activeId' = nextReqId + 1,
    activePrompt' = nextPrompt + 1,
    abortedActive' = false,
    queue' = queue,
    started' = started.append(nextPrompt + 1),
    completed' = completed,
    abortedPrompts' = abortedPrompts,
    steered' = steered,
    dropped' = dropped,
    submitted' = submitted.append(nextPrompt + 1),
    liveOwner' = nextReqId + 1,
    acceptedEvents' = acceptedEvents,
    staleAttempts' = staleAttempts,
    appliedStale' = appliedStale,
  }

  action submitBusy = all {
    activeId != 0,
    nextPrompt < MAX_PROMPTS,
    nextReqId' = nextReqId,
    nextPrompt' = nextPrompt + 1,
    activeId' = activeId,
    activePrompt' = activePrompt,
    abortedActive' = abortedActive,
    queue' = queue.append(nextPrompt + 1),
    started' = started,
    completed' = completed,
    abortedPrompts' = abortedPrompts,
    steered' = steered,
    dropped' = dropped,
    submitted' = submitted.append(nextPrompt + 1),
    liveOwner' = liveOwner,
    acceptedEvents' = acceptedEvents,
    staleAttempts' = staleAttempts,
    appliedStale' = appliedStale,
  }

  action delta(rid) = all {
    activeId != 0,
    abortedActive == false,
    rid == activeId,
    acceptedEvents < MAX_EVENTS,
    nextReqId' = nextReqId,
    nextPrompt' = nextPrompt,
    activeId' = activeId,
    activePrompt' = activePrompt,
    abortedActive' = abortedActive,
    queue' = queue,
    started' = started,
    completed' = completed,
    abortedPrompts' = abortedPrompts,
    steered' = steered,
    dropped' = dropped,
    submitted' = submitted,
    liveOwner' = liveOwner,
    acceptedEvents' = acceptedEvents + 1,
    staleAttempts' = staleAttempts,
    appliedStale' = appliedStale,
  }

  /// 任何不属于当前活跃请求的事件：不改变 UI 状态（模型里应用于 UI 的 appliedStale 恒为 0）
  action staleDelta(rid) = all {
    (activeId != 0 and abortedActive == false and rid == activeId) == false,
    staleAttempts < MAX_EVENTS,
    nextReqId' = nextReqId,
    nextPrompt' = nextPrompt,
    activeId' = activeId,
    activePrompt' = activePrompt,
    abortedActive' = abortedActive,
    queue' = queue,
    started' = started,
    completed' = completed,
    abortedPrompts' = abortedPrompts,
    steered' = steered,
    dropped' = dropped,
    submitted' = submitted,
    liveOwner' = liveOwner,
    acceptedEvents' = acceptedEvents,
    staleAttempts' = staleAttempts + 1,
    appliedStale' = appliedStale,
  }

  action abort = all {
    activeId != 0,
    abortedActive == false,
    nextReqId' = nextReqId,
    nextPrompt' = nextPrompt,
    activeId' = activeId,
    activePrompt' = activePrompt,
    abortedActive' = true,
    queue' = [],
    started' = started,
    completed' = completed,
    abortedPrompts' = abortedPrompts,
    steered' = steered,
    dropped' = dropped.concat(queue),
    submitted' = submitted,
    liveOwner' = liveOwner,
    acceptedEvents' = acceptedEvents,
    staleAttempts' = staleAttempts,
    appliedStale' = appliedStale,
  }

  action steer = all {
    activeId != 0,
    abortedActive == false,
    queue.length() > 0,
    nextReqId' = nextReqId,
    nextPrompt' = nextPrompt,
    activeId' = activeId,
    activePrompt' = activePrompt,
    abortedActive' = abortedActive,
    queue' = [],
    started' = started,
    completed' = completed,
    abortedPrompts' = abortedPrompts,
    steered' = steered.concat(queue),
    dropped' = dropped,
    submitted' = submitted,
    liveOwner' = liveOwner,
    acceptedEvents' = acceptedEvents,
    staleAttempts' = staleAttempts,
    appliedStale' = appliedStale,
  }

  action finishOkIdle = all {
    activeId != 0,
    abortedActive == false,
    queue.length() == 0,
    nextReqId' = nextReqId,
    nextPrompt' = nextPrompt,
    activeId' = 0,
    activePrompt' = 0,
    abortedActive' = false,
    queue' = queue,
    started' = started,
    completed' = completed.append(activePrompt),
    abortedPrompts' = abortedPrompts,
    steered' = steered,
    dropped' = dropped,
    submitted' = submitted,
    liveOwner' = 0,
    acceptedEvents' = acceptedEvents,
    staleAttempts' = staleAttempts,
    appliedStale' = appliedStale,
  }

  action finishOkDrain = all {
    activeId != 0,
    abortedActive == false,
    queue.length() > 0,
    nextReqId' = nextReqId + 1,
    nextPrompt' = nextPrompt,
    activeId' = nextReqId + 1,
    activePrompt' = queue.head(),
    abortedActive' = false,
    queue' = queue.tail(),
    started' = started.append(queue.head()),
    completed' = completed.append(activePrompt),
    abortedPrompts' = abortedPrompts,
    steered' = steered,
    dropped' = dropped,
    submitted' = submitted,
    liveOwner' = nextReqId + 1,
    acceptedEvents' = acceptedEvents,
    staleAttempts' = staleAttempts,
    appliedStale' = appliedStale,
  }

  action finishAbortedIdle = all {
    activeId != 0,
    abortedActive,
    queue.length() == 0,
    nextReqId' = nextReqId,
    nextPrompt' = nextPrompt,
    activeId' = 0,
    activePrompt' = 0,
    abortedActive' = false,
    queue' = queue,
    started' = started,
    completed' = completed,
    abortedPrompts' = abortedPrompts.append(activePrompt),
    steered' = steered,
    dropped' = dropped,
    submitted' = submitted,
    liveOwner' = 0,
    acceptedEvents' = acceptedEvents,
    staleAttempts' = staleAttempts,
    appliedStale' = appliedStale,
  }

  action finishAbortedDrain = all {
    activeId != 0,
    abortedActive,
    queue.length() > 0,
    nextReqId' = nextReqId + 1,
    nextPrompt' = nextPrompt,
    activeId' = nextReqId + 1,
    activePrompt' = queue.head(),
    abortedActive' = false,
    queue' = queue.tail(),
    started' = started.append(queue.head()),
    completed' = completed,
    abortedPrompts' = abortedPrompts.append(activePrompt),
    steered' = steered,
    dropped' = dropped,
    submitted' = submitted,
    liveOwner' = nextReqId + 1,
    acceptedEvents' = acceptedEvents,
    staleAttempts' = staleAttempts,
    appliedStale' = appliedStale,
  }

  /// rid 抽样域保持原安全/MBT 模型的 0..8；活性实例中 delta 由 MAX_EVENTS 守卫约束。
  action stepCore = {
    nondet rid = 0.to(8).oneOf()
    any {
      submitIdle,
      submitBusy,
      delta(rid),
      staleDelta(rid),
      abort,
      steer,
      finishOkIdle,
      finishOkDrain,
      finishAbortedIdle,
      finishAbortedDrain,
    }
  }

  val inv_T1_single_inflight = and {
    activeId != 0 implies (activePrompt != 0 and liveOwner == activeId),
    activeId == 0 implies (activePrompt == 0 and liveOwner == 0 and abortedActive == false),
  }

  val inv_T2_fifo_started = strictlyAscending(started)

  val inv_T3_started_accounting = and {
    started.length() == completed.length() + abortedPrompts.length() + (if (activePrompt != 0) 1 else 0),
    members(started) == members(completed).union(members(abortedPrompts)).union(if (activePrompt != 0) Set(activePrompt) else Set()),
  }

  val inv_T4_prompt_accounting = and {
    submitted.length() == queue.length() + steered.length() + started.length() + dropped.length(),
    members(submitted) == members(queue).union(members(steered)).union(members(started)).union(members(dropped)),
  }

  /// abort 丢弃的旧队列项不会复活（既不会重新入队/被引导，也不会被启动/完成）
  val inv_T5_dropped_never_revived = and {
    members(dropped).intersect(members(queue)) == Set(),
    members(dropped).intersect(members(steered)) == Set(),
    members(dropped).intersect(members(started)) == Set(),
  }

  val inv_T6_stale_never_applied = appliedStale == 0


  /// 收尾动作的联合抽象：正常/中止 × 空闲/排空（活性公平性约束对象）
  action finish = any {
    finishOkIdle,
    finishOkDrain,
    finishAbortedIdle,
    finishAbortedDrain,
  }
}

module ui_turn {
  import ui_turn_core(MAX_PROMPTS = 16, MAX_EVENTS = 32).*

  action step = stepCore

  run doubleSubmitQueuesTest = init
    .then(submitIdle)
    .then(submitBusy)
    .then(all {
      assert(activeId == 1),
      assert(activePrompt == 1),
      assert(queue == [2]),
      assert(started == [1]),
      assert(submitted == [1, 2]),
      assert(liveOwner == 1),
      nextReqId' = nextReqId,
      nextPrompt' = nextPrompt,
      activeId' = activeId,
      activePrompt' = activePrompt,
      abortedActive' = abortedActive,
      queue' = queue,
      started' = started,
      completed' = completed,
      abortedPrompts' = abortedPrompts,
      steered' = steered,
      dropped' = dropped,
      submitted' = submitted,
      liveOwner' = liveOwner,
      acceptedEvents' = acceptedEvents,
      staleAttempts' = staleAttempts,
      appliedStale' = appliedStale,
    })

  run staleChunkIgnoredTest = init
    .then(submitIdle)
    .then(staleDelta(99))
    .then(all {
      assert(staleAttempts == 1),
      assert(acceptedEvents == 0),
      assert(appliedStale == 0),
      assert(activeId == 1),
      nextReqId' = nextReqId,
      nextPrompt' = nextPrompt,
      activeId' = activeId,
      activePrompt' = activePrompt,
      abortedActive' = abortedActive,
      queue' = queue,
      started' = started,
      completed' = completed,
      abortedPrompts' = abortedPrompts,
      steered' = steered,
      dropped' = dropped,
      submitted' = submitted,
      liveOwner' = liveOwner,
      acceptedEvents' = acceptedEvents,
      staleAttempts' = staleAttempts,
      appliedStale' = appliedStale,
    })
    .then(delta(1))
    .then(all {
      assert(acceptedEvents == 1),
      nextReqId' = nextReqId,
      nextPrompt' = nextPrompt,
      activeId' = activeId,
      activePrompt' = activePrompt,
      abortedActive' = abortedActive,
      queue' = queue,
      started' = started,
      completed' = completed,
      abortedPrompts' = abortedPrompts,
      steered' = steered,
      dropped' = dropped,
      submitted' = submitted,
      liveOwner' = liveOwner,
      acceptedEvents' = acceptedEvents,
      staleAttempts' = staleAttempts,
      appliedStale' = appliedStale,
    })

  run abortDropsQueueAndLateChunkTest = init
    .then(submitIdle)
    .then(submitBusy)
    .then(abort)
    .then(all {
      assert(abortedActive),
      assert(queue == []),
      assert(dropped == [2]),
      nextReqId' = nextReqId,
      nextPrompt' = nextPrompt,
      activeId' = activeId,
      activePrompt' = activePrompt,
      abortedActive' = abortedActive,
      queue' = queue,
      started' = started,
      completed' = completed,
      abortedPrompts' = abortedPrompts,
      steered' = steered,
      dropped' = dropped,
      submitted' = submitted,
      liveOwner' = liveOwner,
      acceptedEvents' = acceptedEvents,
      staleAttempts' = staleAttempts,
      appliedStale' = appliedStale,
    })
    .then(staleDelta(1))
    .then(finishAbortedIdle)
    .then(all {
      assert(activeId == 0),
      assert(abortedPrompts == [1]),
      assert(staleAttempts == 1),
      nextReqId' = nextReqId,
      nextPrompt' = nextPrompt,
      activeId' = activeId,
      activePrompt' = activePrompt,
      abortedActive' = abortedActive,
      queue' = queue,
      started' = started,
      completed' = completed,
      abortedPrompts' = abortedPrompts,
      steered' = steered,
      dropped' = dropped,
      submitted' = submitted,
      liveOwner' = liveOwner,
      acceptedEvents' = acceptedEvents,
      staleAttempts' = staleAttempts,
      appliedStale' = appliedStale,
    })

  run abortThenSubmitWhileSettlingTest = init
    .then(submitIdle)
    .then(abort)
    .then(submitBusy)
    .then(finishAbortedDrain)
    .then(all {
      assert(activeId == 2),
      assert(activePrompt == 2),
      assert(abortedActive == false),
      assert(abortedPrompts == [1]),
      assert(started == [1, 2]),
      assert(queue == []),
      nextReqId' = nextReqId,
      nextPrompt' = nextPrompt,
      activeId' = activeId,
      activePrompt' = activePrompt,
      abortedActive' = abortedActive,
      queue' = queue,
      started' = started,
      completed' = completed,
      abortedPrompts' = abortedPrompts,
      steered' = steered,
      dropped' = dropped,
      submitted' = submitted,
      liveOwner' = liveOwner,
      acceptedEvents' = acceptedEvents,
      staleAttempts' = staleAttempts,
      appliedStale' = appliedStale,
    })

  run fifoDrainTest = init
    .then(submitIdle)
    .then(submitBusy)
    .then(submitBusy)
    .then(finishOkDrain)
    .then(all {
      assert(activeId == 2),
      assert(activePrompt == 2),
      assert(queue == [3]),
      nextReqId' = nextReqId,
      nextPrompt' = nextPrompt,
      activeId' = activeId,
      activePrompt' = activePrompt,
      abortedActive' = abortedActive,
      queue' = queue,
      started' = started,
      completed' = completed,
      abortedPrompts' = abortedPrompts,
      steered' = steered,
      dropped' = dropped,
      submitted' = submitted,
      liveOwner' = liveOwner,
      acceptedEvents' = acceptedEvents,
      staleAttempts' = staleAttempts,
      appliedStale' = appliedStale,
    })
    .then(finishOkDrain)
    .then(finishOkIdle)
    .then(all {
      assert(activeId == 0),
      assert(completed == [1, 2, 3]),
      assert(started == [1, 2, 3]),
      nextReqId' = nextReqId,
      nextPrompt' = nextPrompt,
      activeId' = activeId,
      activePrompt' = activePrompt,
      abortedActive' = abortedActive,
      queue' = queue,
      started' = started,
      completed' = completed,
      abortedPrompts' = abortedPrompts,
      steered' = steered,
      dropped' = dropped,
      submitted' = submitted,
      liveOwner' = liveOwner,
      acceptedEvents' = acceptedEvents,
      staleAttempts' = staleAttempts,
      appliedStale' = appliedStale,
    })

  run steeringTest = init
    .then(submitIdle)
    .then(submitBusy)
    .then(steer)
    .then(all {
      assert(steered == [2]),
      assert(queue == []),
      nextReqId' = nextReqId,
      nextPrompt' = nextPrompt,
      activeId' = activeId,
      activePrompt' = activePrompt,
      abortedActive' = abortedActive,
      queue' = queue,
      started' = started,
      completed' = completed,
      abortedPrompts' = abortedPrompts,
      steered' = steered,
      dropped' = dropped,
      submitted' = submitted,
      liveOwner' = liveOwner,
      acceptedEvents' = acceptedEvents,
      staleAttempts' = staleAttempts,
      appliedStale' = appliedStale,
    })
    .then(finishOkIdle)
    .then(all {
      assert(completed == [1]),
      assert(steered == [2]),
      nextReqId' = nextReqId,
      nextPrompt' = nextPrompt,
      activeId' = activeId,
      activePrompt' = activePrompt,
      abortedActive' = abortedActive,
      queue' = queue,
      started' = started,
      completed' = completed,
      abortedPrompts' = abortedPrompts,
      steered' = steered,
      dropped' = dropped,
      submitted' = submitted,
      liveOwner' = liveOwner,
      acceptedEvents' = acceptedEvents,
      staleAttempts' = staleAttempts,
      appliedStale' = appliedStale,
    })
}


/**
 * 活性（liveness / fairness）：quint verify --backend tlc 编译为 TLA+ 后由 TLC 检查。
 *
 * TURN-LIV1：在 WF_vars(finish) 下，每个已提交 prompt 最终进入
 * completed / abortedPrompts / steered / dropped 之一（不会永久卡在 queue 或 active）。
 * 小边界：最多 2 条 prompt；事件计数边界为 0（事件与本活性无关，避免无界计数破坏有限状态空间）；
 * stutter 避免终态被 -deadlock 误判。
 */
module ui_turn_liveness {
  import ui_turn_core(MAX_PROMPTS = 2, MAX_EVENTS = 0).*

  val vars = (nextReqId, nextPrompt, activeId, activePrompt, abortedActive, queue, started,
              completed, abortedPrompts, steered, dropped, submitted, liveOwner,
              acceptedEvents, staleAttempts, appliedStale)

  action stutter = all {
    nextReqId' = nextReqId,
    nextPrompt' = nextPrompt,
    activeId' = activeId,
    activePrompt' = activePrompt,
    abortedActive' = abortedActive,
    queue' = queue,
    started' = started,
    completed' = completed,
    abortedPrompts' = abortedPrompts,
    steered' = steered,
    dropped' = dropped,
    submitted' = submitted,
    liveOwner' = liveOwner,
    acceptedEvents' = acceptedEvents,
    staleAttempts' = staleAttempts,
    appliedStale' = appliedStale,
  }

  action step = any {
    stepCore,
    stutter,
  }

  temporal live_T1 =
    finish.weakFair(vars) implies
      1.to(MAX_PROMPTS).forall(p =>
        (p.in(members(submitted))) leadsTo
          (p.in(members(completed)) or p.in(members(abortedPrompts))
           or p.in(members(steered)) or p.in(members(dropped)))
      )
}
