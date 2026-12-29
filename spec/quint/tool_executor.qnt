/**
 * 工具执行器：keyed 幂等协议与非幂等写语义的 Quint 模型
 *
 * 对应实现：
 *   - src/tools/idempotency.ts（IdempotencyStore: claim/complete/release/get）
 *   - src/tools/executor.ts（ToolExecutor.invokePrepared 的 keyed 分支）
 *
 * 抽象：
 *   - 单一幂等键（固定 semanticKey 与 toolName，忽略 scope hash）。
 *   - 每次 caller 调用抽象为一个 action，原子地完成 claim + 执行/回放 + 收尾。
 *     这样建模的是存储侧可见的终态，避免引入真实时间与并发重试。
 *   - kind 在 init 时非确定选取：
 *       "keyed_write"           sideEffect=write, idempotency=keyed
 *       "keyed_read"            sideEffect=read,  idempotency=keyed
 *       "nonidempotent_write"   sideEffect=write, idempotency=non_idempotent
 *   - 不建模：TTL 过期（真实时间）、pRetry 重试循环内部次数、non_idempotent 的
 *     UPSTREAM_TRANSIENT 重试（maxRetries=0，无重试路径）。
 *   - outcomes 记录每次调用对外可见的结果标签，lastReturnedOutput 记录返回的输出序号
 *     （失败为 -1），两者都由回放适配器从 ToolResultEnvelope 观察得到。
 *
 * 不变量/场景（与 docs/formal/invariant-registry.md 对齐）：
 *   inv_key_locked_no_success  锁存（in_progress）期间不会产生 ok / replayed / retryable 结果（A4）
 *   inv_key_replay_output      回放返回的输出恒等于首次成功的输出（A4）
 *   inv_key_output_pointer     成功态下 keyOutput 指向最近一次真实执行（A3/A4）
 *   inv_key_nonidem_isolated   非幂等写永不使用幂等键、永不回放（A5）
 *   keyedWriteReplayTest       A4：成功只执行一次并回放
 *   keyedWriteTimeoutLocksTest A4：keyed 写超时 -> 锁保留，后续同键调用 AMBIGUOUS_OUTCOME 且不再执行
 *   keyedReadTimeoutTest       A4（D5）：keyed 读超时 -> 释放键，可安全重试
 *   keyedErrorReleasesTest     A4：非歧义工具错误 -> 释放键，可重新执行
 *   keyedAmbiguousErrorTest    A4：歧义工具错误 -> 锁保留
 *   nonIdemTimeoutTest         A5：非幂等写超时 -> AMBIGUOUS_OUTCOME，不重试
 *   keyedWriteAbortLocksTest   A9（#3）：keyed 写执行中被中止 -> 保留锁，后续同键调用 AMBIGUOUS_OUTCOME
 *   keyedReadAbortReleasesTest A9（#3）：keyed 读被中止 -> 释放键，可安全重试
 *   keyedWriteCompleteFailLocksTest  A9（#3）：keyed 写 complete() 落库失败 -> 保留锁并返回 AMBIGUOUS_OUTCOME
 *   keyedReadCompleteFailReleasesTest A9（#3）：keyed 读 complete() 失败 -> 释放键
 */
module tool_executor {
  pure val KINDS = Set("keyed_write", "keyed_read", "nonidempotent_write")
  pure val OUTCOME_OK = "ok"
  pure val OUTCOME_REPLAYED = "replayed"
  pure val OUTCOME_BUSY = "ambiguous_busy"
  pure val OUTCOME_AMBIGUOUS_TIMEOUT = "ambiguous_timeout"
  pure val OUTCOME_RETRY_TIMEOUT = "timeout_retryable"
  pure val OUTCOME_ERROR = "error"
  pure val OUTCOME_AMBIGUOUS_ERROR = "ambiguous_error"
  pure val OUTCOME_ABORTED = "aborted"
  pure val OUTCOME_AMBIGUOUS_COMPLETE = "ambiguous_complete"

  var kind: str
  var keyState: str                 // "absent" | "in_progress" | "succeeded"（非幂等恒为 absent）
  var keyOutput: int                // keyState == "succeeded" 时的输出序号
  var attempts: int                 // 工具体真实被调用的次数
  var nextSeq: int                  // 下一次真实执行的输出序号（从 1 起）
  var lastOutcome: str
  var lastReturnedOutput: int       // 本次调用返回的数据序号，失败/回放外为 -1
  var outcomes: List[str]

  pure def isKeyed(k: str): bool = k != "nonidempotent_write"

  action initWith(k) = all {
    kind' = k,
    keyState' = "absent",
    keyOutput' = 0,
    attempts' = 0,
    nextSeq' = 1,
    lastOutcome' = "",
    lastReturnedOutput' = -1,
    outcomes' = [],
  }

  action init = {
    nondet k = KINDS.oneOf()
    initWith(k)
  }

  /// 无键 or 键空闲时的正常成功调用
  action callSucceed = all {
    not(isKeyed(kind)) or keyState == "absent",
    attempts' = attempts + 1,
    nextSeq' = nextSeq + 1,
    keyState' = if (isKeyed(kind)) "succeeded" else "absent",
    keyOutput' = if (isKeyed(kind)) nextSeq else keyOutput,
    lastOutcome' = OUTCOME_OK,
    lastReturnedOutput' = nextSeq,
    outcomes' = outcomes.append(OUTCOME_OK),
    kind' = kind,
  }

  /// 同键重放：不再调用工具体
  action callReplay = all {
    isKeyed(kind),
    keyState == "succeeded",
    lastOutcome' = OUTCOME_REPLAYED,
    lastReturnedOutput' = keyOutput,
    outcomes' = outcomes.append(OUTCOME_REPLAYED),
    kind' = kind,
    keyState' = keyState,
    keyOutput' = keyOutput,
    attempts' = attempts,
    nextSeq' = nextSeq,
  }

  /// 同键在途：拒绝并发重复执行
  action callBlocked = all {
    isKeyed(kind),
    keyState == "in_progress",
    lastOutcome' = OUTCOME_BUSY,
    lastReturnedOutput' = -1,
    outcomes' = outcomes.append(OUTCOME_BUSY),
    kind' = kind,
    keyState' = keyState,
    keyOutput' = keyOutput,
    attempts' = attempts,
    nextSeq' = nextSeq,
  }

  /// 超时：keyed 写保留锁，keyed 读释放锁，非幂等写不建键
  action callTimeout = all {
    not(isKeyed(kind)) or keyState == "absent",
    attempts' = attempts + 1,
    nextSeq' = nextSeq + 1,
    keyState' = if (kind == "keyed_write") "in_progress" else "absent",
    keyOutput' = keyOutput,
    lastOutcome' =
      if (kind == "keyed_read") OUTCOME_RETRY_TIMEOUT else OUTCOME_AMBIGUOUS_TIMEOUT,
    lastReturnedOutput' = -1,
    outcomes' = outcomes.append(
      if (kind == "keyed_read") OUTCOME_RETRY_TIMEOUT else OUTCOME_AMBIGUOUS_TIMEOUT
    ),
    kind' = kind,
  }

  /// 非歧义工具错误：释放键
  action callError = all {
    not(isKeyed(kind)) or keyState == "absent",
    attempts' = attempts + 1,
    nextSeq' = nextSeq + 1,
    keyState' = "absent",
    keyOutput' = keyOutput,
    lastOutcome' = OUTCOME_ERROR,
    lastReturnedOutput' = -1,
    outcomes' = outcomes.append(OUTCOME_ERROR),
    kind' = kind,
  }

  /// 歧义工具错误（ambiguous=true）：keyed 写保留锁
  action callAmbiguousError = all {
    isKeyed(kind),
    keyState == "absent",
    attempts' = attempts + 1,
    nextSeq' = nextSeq + 1,
    keyState' = "in_progress",
    keyOutput' = keyOutput,
    lastOutcome' = OUTCOME_AMBIGUOUS_ERROR,
    lastReturnedOutput' = -1,
    outcomes' = outcomes.append(OUTCOME_AMBIGUOUS_ERROR),
    kind' = kind,
  }

  /// 执行中被中止（#3）：keyed 写可能已发出外部请求，保留锁；keyed 读释放。
  action callAbort = all {
    not(isKeyed(kind)) or keyState == "absent",
    attempts' = attempts + 1,
    nextSeq' = nextSeq + 1,
    keyState' = if (kind == "keyed_write") "in_progress" else "absent",
    keyOutput' = keyOutput,
    lastOutcome' = OUTCOME_ABORTED,
    lastReturnedOutput' = -1,
    outcomes' = outcomes.append(OUTCOME_ABORTED),
    kind' = kind,
  }

  /// 工具体成功但 idempotencyStore.complete() 落库失败（#3）：keyed 写保留锁并 AMBIGUOUS，keyed 读释放键。
  action callCompleteError = all {
    isKeyed(kind),
    keyState == "absent",
    attempts' = attempts + 1,
    nextSeq' = nextSeq + 1,
    keyState' = if (kind == "keyed_write") "in_progress" else "absent",
    keyOutput' = keyOutput,
    lastOutcome' = if (kind == "keyed_write") OUTCOME_AMBIGUOUS_COMPLETE else OUTCOME_ERROR,
    lastReturnedOutput' = -1,
    outcomes' = outcomes.append(
      if (kind == "keyed_write") OUTCOME_AMBIGUOUS_COMPLETE else OUTCOME_ERROR
    ),
    kind' = kind,
  }

  action step = any {
    callSucceed,
    callReplay,
    callBlocked,
    callTimeout,
    callError,
    callAmbiguousError,
    callAbort,
    callCompleteError,
  }

  /// 锁存期间（in_progress）不可能返回 ok / replayed / timeout_retryable
  val inv_key_locked_no_success =
    (keyState == "in_progress") implies
      lastOutcome.in(Set(
        OUTCOME_BUSY,
        OUTCOME_AMBIGUOUS_TIMEOUT,
        OUTCOME_AMBIGUOUS_ERROR,
        OUTCOME_ABORTED,
        OUTCOME_AMBIGUOUS_COMPLETE
      ))

  /// 回放输出恒等于 keyOutput
  val inv_key_replay_output =
    (lastOutcome == OUTCOME_REPLAYED) implies
      (keyState == "succeeded" and lastReturnedOutput == keyOutput)

  /// 成功态的输出指针
  val inv_key_output_pointer =
    (keyState == "succeeded") implies (keyOutput == nextSeq - 1 and keyOutput >= 1)

  /// 非幂等写：永不使用幂等键、永不回放
  val inv_key_nonidem_isolated =
    (kind == "nonidempotent_write") implies all {
      keyState == "absent",
      keyOutput == 0,
      outcomes.foldl(0, (acc, o) => if (o == OUTCOME_REPLAYED) acc + 1 else acc) == 0,
    }


  run keyedWriteReplayTest = initWith("keyed_write")
    .then(callSucceed)
    .then(all {
      assert(keyState == "succeeded"),
      assert(attempts == 1),
      assert(keyOutput == 1),
      assert(lastReturnedOutput == 1),
      kind' = kind, keyState' = keyState, keyOutput' = keyOutput,
      attempts' = attempts, nextSeq' = nextSeq, lastOutcome' = lastOutcome,
      lastReturnedOutput' = lastReturnedOutput, outcomes' = outcomes,
    })
    .then(callReplay)
    .then(all {
      assert(attempts == 1),
      assert(lastOutcome == "replayed"),
      assert(lastReturnedOutput == 1),
      assert(keyOutput == 1),
      kind' = kind, keyState' = keyState, keyOutput' = keyOutput,
      attempts' = attempts, nextSeq' = nextSeq, lastOutcome' = lastOutcome,
      lastReturnedOutput' = lastReturnedOutput, outcomes' = outcomes,
    })

  run keyedWriteTimeoutLocksTest = initWith("keyed_write")
    .then(callTimeout)
    .then(all {
      assert(keyState == "in_progress"),
      assert(lastOutcome == "ambiguous_timeout"),
      assert(attempts == 1),
      kind' = kind, keyState' = keyState, keyOutput' = keyOutput,
      attempts' = attempts, nextSeq' = nextSeq, lastOutcome' = lastOutcome,
      lastReturnedOutput' = lastReturnedOutput, outcomes' = outcomes,
    })
    .then(callBlocked)
    .then(all {
      assert(keyState == "in_progress"),
      assert(lastOutcome == "ambiguous_busy"),
      assert(attempts == 1),
      kind' = kind, keyState' = keyState, keyOutput' = keyOutput,
      attempts' = attempts, nextSeq' = nextSeq, lastOutcome' = lastOutcome,
      lastReturnedOutput' = lastReturnedOutput, outcomes' = outcomes,
    })

  run keyedReadTimeoutTest = initWith("keyed_read")
    .then(callTimeout)
    .then(all {
      assert(keyState == "absent"),
      assert(lastOutcome == "timeout_retryable"),
      assert(attempts == 1),
      kind' = kind, keyState' = keyState, keyOutput' = keyOutput,
      attempts' = attempts, nextSeq' = nextSeq, lastOutcome' = lastOutcome,
      lastReturnedOutput' = lastReturnedOutput, outcomes' = outcomes,
    })
    .then(callSucceed)
    .then(all {
      assert(keyState == "succeeded"),
      assert(attempts == 2),
      assert(lastOutcome == "ok"),
      kind' = kind, keyState' = keyState, keyOutput' = keyOutput,
      attempts' = attempts, nextSeq' = nextSeq, lastOutcome' = lastOutcome,
      lastReturnedOutput' = lastReturnedOutput, outcomes' = outcomes,
    })

  run keyedErrorReleasesTest = initWith("keyed_write")
    .then(callError)
    .then(all {
      assert(keyState == "absent"),
      assert(lastOutcome == "error"),
      assert(attempts == 1),
      kind' = kind, keyState' = keyState, keyOutput' = keyOutput,
      attempts' = attempts, nextSeq' = nextSeq, lastOutcome' = lastOutcome,
      lastReturnedOutput' = lastReturnedOutput, outcomes' = outcomes,
    })
    .then(callSucceed)
    .then(all {
      assert(keyState == "succeeded"),
      assert(attempts == 2),
      assert(keyOutput == 2),
      kind' = kind, keyState' = keyState, keyOutput' = keyOutput,
      attempts' = attempts, nextSeq' = nextSeq, lastOutcome' = lastOutcome,
      lastReturnedOutput' = lastReturnedOutput, outcomes' = outcomes,
    })

  run keyedAmbiguousErrorTest = initWith("keyed_write")
    .then(callAmbiguousError)
    .then(all {
      assert(keyState == "in_progress"),
      assert(lastOutcome == "ambiguous_error"),
      kind' = kind, keyState' = keyState, keyOutput' = keyOutput,
      attempts' = attempts, nextSeq' = nextSeq, lastOutcome' = lastOutcome,
      lastReturnedOutput' = lastReturnedOutput, outcomes' = outcomes,
    })
    .then(callBlocked)
    .then(all {
      assert(lastOutcome == "ambiguous_busy"),
      assert(attempts == 1),
      kind' = kind, keyState' = keyState, keyOutput' = keyOutput,
      attempts' = attempts, nextSeq' = nextSeq, lastOutcome' = lastOutcome,
      lastReturnedOutput' = lastReturnedOutput, outcomes' = outcomes,
    })

  run keyedWriteAbortLocksTest = initWith("keyed_write")
    .then(callAbort)
    .then(all {
      assert(keyState == "in_progress"),
      assert(lastOutcome == "aborted"),
      assert(attempts == 1),
      kind' = kind, keyState' = keyState, keyOutput' = keyOutput,
      attempts' = attempts, nextSeq' = nextSeq, lastOutcome' = lastOutcome,
      lastReturnedOutput' = lastReturnedOutput, outcomes' = outcomes,
    })
    .then(callBlocked)
    .then(all {
      assert(keyState == "in_progress"),
      assert(lastOutcome == "ambiguous_busy"),
      assert(attempts == 1),
      kind' = kind, keyState' = keyState, keyOutput' = keyOutput,
      attempts' = attempts, nextSeq' = nextSeq, lastOutcome' = lastOutcome,
      lastReturnedOutput' = lastReturnedOutput, outcomes' = outcomes,
    })

  run keyedReadAbortReleasesTest = initWith("keyed_read")
    .then(callAbort)
    .then(all {
      assert(keyState == "absent"),
      assert(lastOutcome == "aborted"),
      kind' = kind, keyState' = keyState, keyOutput' = keyOutput,
      attempts' = attempts, nextSeq' = nextSeq, lastOutcome' = lastOutcome,
      lastReturnedOutput' = lastReturnedOutput, outcomes' = outcomes,
    })
    .then(callSucceed)
    .then(all {
      assert(keyState == "succeeded"),
      assert(attempts == 2),
      kind' = kind, keyState' = keyState, keyOutput' = keyOutput,
      attempts' = attempts, nextSeq' = nextSeq, lastOutcome' = lastOutcome,
      lastReturnedOutput' = lastReturnedOutput, outcomes' = outcomes,
    })

  run keyedWriteCompleteFailLocksTest = initWith("keyed_write")
    .then(callCompleteError)
    .then(all {
      assert(keyState == "in_progress"),
      assert(lastOutcome == "ambiguous_complete"),
      assert(attempts == 1),
      kind' = kind, keyState' = keyState, keyOutput' = keyOutput,
      attempts' = attempts, nextSeq' = nextSeq, lastOutcome' = lastOutcome,
      lastReturnedOutput' = lastReturnedOutput, outcomes' = outcomes,
    })
    .then(callBlocked)
    .then(all {
      assert(lastOutcome == "ambiguous_busy"),
      assert(attempts == 1),
      kind' = kind, keyState' = keyState, keyOutput' = keyOutput,
      attempts' = attempts, nextSeq' = nextSeq, lastOutcome' = lastOutcome,
      lastReturnedOutput' = lastReturnedOutput, outcomes' = outcomes,
    })

  run keyedReadCompleteFailReleasesTest = initWith("keyed_read")
    .then(callCompleteError)
    .then(all {
      assert(keyState == "absent"),
      assert(lastOutcome == "error"),
      kind' = kind, keyState' = keyState, keyOutput' = keyOutput,
      attempts' = attempts, nextSeq' = nextSeq, lastOutcome' = lastOutcome,
      lastReturnedOutput' = lastReturnedOutput, outcomes' = outcomes,
    })
    .then(callSucceed)
    .then(all {
      assert(keyState == "succeeded"),
      assert(attempts == 2),
      kind' = kind, keyState' = keyState, keyOutput' = keyOutput,
      attempts' = attempts, nextSeq' = nextSeq, lastOutcome' = lastOutcome,
      lastReturnedOutput' = lastReturnedOutput, outcomes' = outcomes,
    })

  run nonIdemTimeoutTest = initWith("nonidempotent_write")
    .then(callTimeout)
    .then(all {
      assert(keyState == "absent"),
      assert(lastOutcome == "ambiguous_timeout"),
      assert(attempts == 1),
      kind' = kind, keyState' = keyState, keyOutput' = keyOutput,
      attempts' = attempts, nextSeq' = nextSeq, lastOutcome' = lastOutcome,
      lastReturnedOutput' = lastReturnedOutput, outcomes' = outcomes,
    })
}
