/**
 * 会话互斥锁：SessionLockManager 的 Quint 模型
 *
 * 对应实现：src/session/lock.ts（SessionLockManager，busyPolicy = 'queue' | 'reject'）
 *
 * 抽象：
 *   - 单把会话锁（同一 userId+sessionId），HANDLES = {0..15} 是十六次并发请求（每条 trace 最多用到其中一部分）。
 *   - mode 在 init 时非确定选取 "queue" | "reject"，一条 trace 内固定。
 *   - 每个 handle 最多请求一次；请求后进入 requested。
 *   - busy/holder/queue 是锁的内部状态；MBT 回放只看外部可观测的
 *     busy（isBusy）、mode 与任务终态顺序（completed / rejected / aborted）。
 *
 * 不变量（与 docs/formal/invariant-registry.md 对齐）：
 *   inv_L1                      互斥与结构良构：busy <-> 有 holder，queue 无重复，holder 不在 queue，holder ∈ requested
 *   inv_L2_completed_order      队列模式 FIFO：completed 严格等于 requested 中已完成元素按请求顺序过滤
 *   inv_L2_queue_shape          queue 恰好是 requested 中尚未终态且非当前 holder 的元素（FIFO 顺序）
 *   inv_L3                      拒绝模式不排队且记账守恒
 *   inv_L5                      清理：所有请求都已终态 => 锁空闲且队列为空
 *   inv_L6_terminal_disjoint    终态互斥：completed / rejected / aborted 两两不相交，且都 ⊆ requested
 *   （L4 多会话隔离由 L0 属性测试覆盖，单键模型不建模）
 */
module session_lock_core {
  /// 16 个一次性请求句柄：远大于单条 trace 的最大步数，避免提前耗尽句柄导致
  /// 模拟器按「更长的 trace 更优」筛选时丢弃包含 requestRejected / abortQueued 的短路径。
  /// 请求句柄集合由实例化方给出：安全模型用 0..15，TLC 活性模型用小边界。
  const HANDLES: Set[int]
  pure val MODES = Set("queue", "reject")

  var mode: str
  var busy: bool
  var holder: int
  var queue: List[int]
  var requested: List[int]
  var completed: List[int]
  var rejected: List[int]
  var aborted: List[int]

  pure def members(xs: List[int]): Set[int] =
    xs.foldl(Set(), (acc, x) => acc.union(Set(x)))

  pure def removeOne(xs: List[int], x: int): List[int] =
    xs.foldl([], (acc, y) => if (y == x) acc else acc.append(y))

  pure def filterBy(xs: List[int], keep: Set[int]): List[int] =
    xs.foldl([], (acc, x) => if (x.in(keep)) acc.append(x) else acc)

  action initWith(m) = all {
    mode' = m,
    busy' = false,
    holder' = -1,
    queue' = [],
    requested' = [],
    completed' = [],
    rejected' = [],
    aborted' = [],
  }

  action init = {
    nondet m = MODES.oneOf()
    initWith(m)
  }

  /// 空闲时请求：两种模式都立即获得锁
  action requestFree(h) = all {
    not(busy),
    not(h.in(members(requested))),
    busy' = true,
    holder' = h,
    queue' = queue,
    requested' = requested.append(h),
    completed' = completed,
    rejected' = rejected,
    aborted' = aborted,
    mode' = mode,
  }

  /// queue 模式下忙时请求：排队等待
  action requestQueued(h) = all {
    mode == "queue",
    busy,
    not(h.in(members(requested))),
    busy' = busy,
    holder' = holder,
    queue' = queue.append(h),
    requested' = requested.append(h),
    completed' = completed,
    rejected' = rejected,
    aborted' = aborted,
    mode' = mode,
  }

  /// reject 模式下忙时请求：立即 SESSION_BUSY
  action requestRejected(h) = all {
    mode == "reject",
    busy,
    not(h.in(members(requested))),
    busy' = busy,
    holder' = holder,
    queue' = queue,
    requested' = requested.append(h),
    completed' = completed,
    rejected' = rejected.append(h),
    aborted' = aborted,
    mode' = mode,
  }

  /// 当前持有者正常完成；若队列非空则按 FIFO 交给队首
  action complete(h) = all {
    busy and holder == h,
    completed' = completed.append(h),
    busy' = queue.length() > 0,
    holder' = if (queue.length() > 0) queue.head() else -1,
    queue' = if (queue.length() > 0) queue.tail() else queue,
    requested' = requested,
    rejected' = rejected,
    aborted' = aborted,
    mode' = mode,
  }

  /// 当前持有者被 abort；锁同样按 FIFO 交给下一排队者
  action abortRunning(h) = all {
    busy and holder == h,
    aborted' = aborted.append(h),
    busy' = queue.length() > 0,
    holder' = if (queue.length() > 0) queue.head() else -1,
    queue' = if (queue.length() > 0) queue.tail() else queue,
    requested' = requested,
    completed' = completed,
    rejected' = rejected,
    mode' = mode,
  }

  /// 排队中的请求被 caller abort：从队列移除且永不执行
  action abortQueued(h) = all {
    h.in(members(queue)),
    queue' = removeOne(queue, h),
    aborted' = aborted.append(h),
    busy' = busy,
    holder' = holder,
    requested' = requested,
    completed' = completed,
    rejected' = rejected,
    mode' = mode,
  }

  action stepCore = {
    nondet h = HANDLES.oneOf()
    any {
      requestFree(h),
      requestQueued(h),
      requestRejected(h),
      complete(h),
      abortRunning(h),
      abortQueued(h),
    }
  }

  /// L1：互斥与良构
  val inv_L1 = all {
    busy == (holder != -1),
    members(queue).size() == queue.length(),
    not(holder.in(members(queue))),
    busy implies holder.in(members(requested)),
  }

  /// L2：队列模式下完成顺序与请求顺序一致（FIFO）
  val inv_L2_completed_order =
    (mode == "queue") implies
      completed == filterBy(requested, members(completed))

  /// L3：拒绝模式不排队，且请求数 = 各终态 + 在途
  val inv_L3 =
    (mode == "reject") implies all {
      queue.length() == 0,
      requested.length()
        == completed.length() + rejected.length() + aborted.length()
           + (if (busy) 1 else 0),
    }

  /// L6：中止/拒绝/完成三类终态两两不相交，且都来自已请求集合
  val inv_L6_terminal_disjoint = all {
    members(completed).intersect(members(rejected)).size() == 0,
    members(completed).intersect(members(aborted)).size() == 0,
    members(rejected).intersect(members(aborted)).size() == 0,
    members(completed).union(members(rejected)).union(members(aborted)).subseteq(members(requested)),
  }

  /// L5：全部请求都已终态时锁必然空闲且无排队
  val inv_L5 =
    (requested.length() == completed.length() + rejected.length() + aborted.length())
      implies (not(busy) and queue.length() == 0)

  /// L2：queue 恰为尚未终态且非 holder 的请求，保持请求顺序
  val inv_L2_queue_shape =
    (mode == "queue") implies
      queue == filterBy(
        requested,
        members(requested).exclude(members(completed))
          .exclude(members(rejected))
          .exclude(members(aborted))
          .exclude(if (busy) Set(holder) else Set()),
      )


  /// 推进锁的“服务动作”：完成当前持有者或中止当前持有者（活性公平性约束的对象）
  action service = {
    nondet h = HANDLES.oneOf()
    any {
      complete(h),
      abortRunning(h),
    }
  }
}

module session_lock {
  import session_lock_core(HANDLES = 0.to(15)).*

  /// 顶层 step 必须是 any { ... } 形式；包装 core 的 stepCore 保持原有 trace 动作名。
  action step = stepCore

  run fifoOrderTest = initWith("queue")
    .then(requestFree(0))
    .then(requestQueued(1))
    .then(requestQueued(2))
    .then(complete(0))
    .then(all {
      assert(busy and holder == 1 and queue == [2]),
      mode' = mode, busy' = busy, holder' = holder, queue' = queue,
      requested' = requested, completed' = completed, rejected' = rejected, aborted' = aborted,
    })
    .then(complete(1))
    .then(complete(2))
    .then(all {
      assert(not(busy) and holder == -1 and queue == []),
      assert(completed == [0, 1, 2]),
      assert(requested == [0, 1, 2]),
      mode' = mode, busy' = busy, holder' = holder, queue' = queue,
      requested' = requested, completed' = completed, rejected' = rejected, aborted' = aborted,
    })

  run rejectBusyTest = initWith("reject")
    .then(requestFree(0))
    .then(requestRejected(1))
    .then(all {
      assert(busy and holder == 0 and queue == []),
      assert(rejected == [1]),
      mode' = mode, busy' = busy, holder' = holder, queue' = queue,
      requested' = requested, completed' = completed, rejected' = rejected, aborted' = aborted,
    })
    .then(complete(0))
    .then(requestFree(2))
    .then(complete(2))
    .then(all {
      assert(not(busy)),
      assert(completed == [0, 2]),
      assert(requested == [0, 1, 2]),
      mode' = mode, busy' = busy, holder' = holder, queue' = queue,
      requested' = requested, completed' = completed, rejected' = rejected, aborted' = aborted,
    })

  run abortQueuedTest = initWith("queue")
    .then(requestFree(0))
    .then(requestQueued(1))
    .then(requestQueued(2))
    .then(abortQueued(1))
    .then(all {
      assert(aborted == [1] and queue == [2] and holder == 0),
      mode' = mode, busy' = busy, holder' = holder, queue' = queue,
      requested' = requested, completed' = completed, rejected' = rejected, aborted' = aborted,
    })
    .then(complete(0))
    .then(complete(2))
    .then(all {
      assert(not(busy)),
      assert(completed == [0, 2]),
      assert(aborted == [1]),
      mode' = mode, busy' = busy, holder' = holder, queue' = queue,
      requested' = requested, completed' = completed, rejected' = rejected, aborted' = aborted,
    })

  run abortRunningTest = initWith("queue")
    .then(requestFree(0))
    .then(requestQueued(1))
    .then(abortRunning(0))
    .then(all {
      assert(busy and holder == 1 and queue == []),
      assert(aborted == [0]),
      mode' = mode, busy' = busy, holder' = holder, queue' = queue,
      requested' = requested, completed' = completed, rejected' = rejected, aborted' = aborted,
    })
    .then(complete(1))
    .then(all {
      assert(not(busy)),
      assert(completed == [1]),
      mode' = mode, busy' = busy, holder' = holder, queue' = queue,
      requested' = requested, completed' = completed, rejected' = rejected, aborted' = aborted,
    })

  run abortRunningRejectTest = initWith("reject")
    .then(requestFree(0))
    .then(abortRunning(0))
    .then(requestFree(1))
    .then(complete(1))
    .then(all {
      assert(not(busy)),
      assert(aborted == [0]),
      assert(completed == [1]),
      mode' = mode, busy' = busy, holder' = holder, queue' = queue,
      requested' = requested, completed' = completed, rejected' = rejected, aborted' = aborted,
    })
}


/**
 * 活性（liveness / fairness）：quint verify --backend tlc 将本模块编译为 TLA+，由 TLC 检查。
 *
 * LOCK-LIV1：在 WF_vars(service)（complete 或 abortRunning 持续可用则最终发生）下，
 * 每个已请求的 handle 最终进入 completed / rejected / aborted 之一。
 * 小边界 HANDLES = {0,1,2} 使 TLC 状态空间有限；stutter 避免 -deadlock 把终态误判为死锁。
 */
module session_lock_liveness {
  import session_lock_core(HANDLES = Set(0, 1, 2)).*

  val vars = (mode, busy, holder, queue, requested, completed, rejected, aborted)

  action stutter = all {
    mode' = mode,
    busy' = busy,
    holder' = holder,
    queue' = queue,
    requested' = requested,
    completed' = completed,
    rejected' = rejected,
    aborted' = aborted,
  }

  action step = any {
    stepCore,
    stutter,
  }

  temporal live_L1 =
    service.weakFair(vars) implies
      HANDLES.forall(h =>
        (h.in(members(requested))) leadsTo
          (h.in(members(completed)) or h.in(members(rejected)) or h.in(members(aborted)))
      )
}
