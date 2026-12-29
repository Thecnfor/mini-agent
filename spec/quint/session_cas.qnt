/**
 * 会话存储：乐观 CAS 的 Quint 模型
 *
 * 对应实现：
 *   - src/session/memory-store.ts（InMemorySessionStore）
 *   - src/session/sqlite-store.ts（SqliteSessionStore）
 *
 * 抽象：
 *   - 只建模一个会话 SID 与两个 handle（0/1）。handle 持有本地缓存版本，
 *     追加时携带 expectedVersion = cachedVersion；SQLite 的两个连接、或同一
 *     内存存储上的两个调用方，都映射为这两个 handle。
 *   - 初始 version 统一为 0（SQLite 实现从 1 开始，属于实现差异，由回放适配器归一化）。
 *   - 消息内容无关紧要，log 只记录消息序号。
 *
 * 不变量/场景（与 docs/formal/invariant-registry.md 对齐）：
 *   inv_I1  append-only：已存日志无重复
 *   inv_I2  版本记账：version == log.length
 *   inv_I5  缓存不超前：所有 handle 的 cachedVersion <= 当前 version
 *   staleRejectedTest      I3：过期 expectedVersion 被拒绝且无副作用
 *   noCasInvalidatesTest   I4 + I5：无 CAS 追加让其他 handle 缓存过期，但日志仍一致
 *   batchAtomicTest        I6（#4）：原子批量追加 2 条消息，version 同步 +2
 *   staleBatchRejectedTest I6（#4）：过期 expectedVersion 的批量追加整批拒绝、无半落盘
 */
module session_cas {
  type Session = { version: int, log: List[int] }
  type Handle = { cachedVersion: int }

  pure val HANDLES = Set(0, 1)
  pure val SID = "s1"

  var sessions: str -> Session
  var handles: int -> Handle
  var nextMsgId: int

  action init = all {
    sessions' = Map(SID -> { version: 0, log: [] }),
    handles' = HANDLES.mapBy(_ => { cachedVersion: 0 }),
    nextMsgId' = 0,
  }

  /// 正常 CAS 追加：仅当 handle 的缓存版本等于存储版本时生效
  action appendCas(h) = all {
    handles.get(h).cachedVersion == sessions.get(SID).version,
    sessions' = sessions.set(SID, {
      version: sessions.get(SID).version + 1,
      log: sessions.get(SID).log.append(nextMsgId),
    }),
    handles' = handles.set(h, { cachedVersion: sessions.get(SID).version + 1 }),
    nextMsgId' = nextMsgId + 1,
  }

  /// 过期 expectedVersion 的追加：必须被拒绝（存储不变），并把该 handle 缓存刷新到最新版本
  action staleAppend(h) = all {
    handles.get(h).cachedVersion < sessions.get(SID).version,
    sessions' = sessions,
    handles' = handles.set(h, { cachedVersion: sessions.get(SID).version }),
    nextMsgId' = nextMsgId,
  }

  /// 不带 expectedVersion（last-writer-wins）：总能成功，但不更新任何 handle 的缓存
  action appendNoCas(h) = all {
    sessions' = sessions.set(SID, {
      version: sessions.get(SID).version + 1,
      log: sessions.get(SID).log.append(nextMsgId),
    }),
    handles' = handles,
    nextMsgId' = nextMsgId + 1,
  }

  /// 原子批量 CAS 追加（#4）：整批追加 2 条消息，version 同步 +2。
  action appendBatchCas(h) = all {
    handles.get(h).cachedVersion == sessions.get(SID).version,
    sessions' = sessions.set(SID, {
      version: sessions.get(SID).version + 2,
      log: sessions.get(SID).log.append(nextMsgId).append(nextMsgId + 1),
    }),
    handles' = handles.set(h, { cachedVersion: sessions.get(SID).version + 2 }),
    nextMsgId' = nextMsgId + 2,
  }

  /// 过期 expectedVersion 的批量追加（#4）：必须整批拒绝（无半落盘），并刷新该 handle 缓存。
  action staleBatchAppend(h) = all {
    handles.get(h).cachedVersion < sessions.get(SID).version,
    sessions' = sessions,
    handles' = handles.set(h, { cachedVersion: sessions.get(SID).version }),
    nextMsgId' = nextMsgId,
  }

  /// 从存储重新加载，刷新 handle 的缓存版本
  action reload(h) = all {
    handles' = handles.set(h, { cachedVersion: sessions.get(SID).version }),
    sessions' = sessions,
    nextMsgId' = nextMsgId,
  }

  action step = {
    nondet h = HANDLES.oneOf()
    any {
      appendCas(h),
      staleAppend(h),
      appendNoCas(h),
      appendBatchCas(h),
      staleBatchAppend(h),
      reload(h),
    }
  }

  /// I1：日志中不存在重复消息（append-only 且无重复）
  val inv_I1 =
    sessions.get(SID).log.foldl(Set(), (acc, x) => acc.union(Set(x))).size()
      == sessions.get(SID).log.length()

  /// I2：version 与日志长度严格同步
  val inv_I2 = sessions.get(SID).version == sessions.get(SID).log.length()

  /// I5：任何 handle 的缓存版本都不会超前于存储版本
  val inv_I5 =
    HANDLES.forall(h => handles.get(h).cachedVersion <= sessions.get(SID).version)

  run appendTest = init.then(appendCas(0)).then(all {
    assert(sessions.get(SID).version == 1),
    assert(sessions.get(SID).log == [0]),
    assert(handles.get(0).cachedVersion == 1),
    assert(nextMsgId == 1),
    sessions' = sessions,
    handles' = handles,
    nextMsgId' = nextMsgId,
  })

  run staleRejectedTest = init
    .then(appendCas(0))
    .then(staleAppend(1))
    .then(all {
      assert(sessions.get(SID).version == 1),
      assert(sessions.get(SID).log == [0]),
      assert(handles.get(1).cachedVersion == 1),
      assert(nextMsgId == 1),
      sessions' = sessions,
      handles' = handles,
      nextMsgId' = nextMsgId,
    })

  run noCasInvalidatesTest = init
    .then(appendNoCas(0))
    .then(all {
      assert(sessions.get(SID).version == 1),
      assert(sessions.get(SID).log == [0]),
      assert(handles.get(0).cachedVersion == 0),
      assert(handles.get(1).cachedVersion == 0),
      sessions' = sessions,
      handles' = handles,
      nextMsgId' = nextMsgId,
    })
    .then(reload(1))
    .then(appendCas(1))
    .then(all {
      assert(sessions.get(SID).version == 2),
      assert(sessions.get(SID).log == [0, 1]),
      assert(handles.get(1).cachedVersion == 2),
      sessions' = sessions,
      handles' = handles,
      nextMsgId' = nextMsgId,
    })

  run batchAtomicTest = init
    .then(appendBatchCas(0))
    .then(all {
      assert(sessions.get(SID).version == 2),
      assert(sessions.get(SID).log == [0, 1]),
      assert(handles.get(0).cachedVersion == 2),
      assert(handles.get(1).cachedVersion == 0),
      assert(nextMsgId == 2),
      sessions' = sessions,
      handles' = handles,
      nextMsgId' = nextMsgId,
    })

  run staleBatchRejectedTest = init
    .then(appendBatchCas(0))
    .then(staleBatchAppend(1))
    .then(all {
      assert(sessions.get(SID).version == 2),
      assert(sessions.get(SID).log == [0, 1]),
      assert(handles.get(1).cachedVersion == 2),
      assert(nextMsgId == 2),
      sessions' = sessions,
      handles' = handles,
      nextMsgId' = nextMsgId,
    })
}
