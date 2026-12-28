/**
 * 前端交互状态机：浮层 / 焦点 / Esc / Ctrl+C / 退出确认的 Quint 模型
 *
 * 对应实现：
 *   - src/cli/state/interaction-machine.ts（XState v5 状态图，App.tsx 实际运行）
 *   - src/cli/state/interaction.ts（decideCtrlC / decideEscape / deriveFocus 纯决策）
 *
 * 抽象：
 *   - overlay ∈ none/help/inspector/sessions/config/model；OPEN 只能从 none 进入
 *     （阻塞式全屏浮层屏蔽全局快捷键）；CLOSE/Esc 从任意浮层回到 none，杜绝焦点卡死。
 *   - busy / hasInput 是对话态环境变量，由 turnStart / turnSettled / typeInput 推进。
 *   - exitArmed 为 Ctrl+C 第一次按下后的确认态，exitTimeout 模拟 2s 定时器复位。
 *   - aborts 记录 decideCtrlC/decideEscape 判定为 abort_active 的次数（可观测投影）。
 *
 * 不变量/场景（见 docs/formal/invariant-registry.md）：
 *   inv_UI_overlay_valid          浮层始终是合法枚举值
 *   inv_UI_exit_requires_idle     退出只可能在非忙、已确认且无待清空输入时发生
 *   openCloseFocusTest            浮层开关后焦点回到对话态；非 none 时再次 OPEN 被忽略
 *   ctrlCDoublePressExitsTest     Ctrl+C 两段式退出
 *   busyCtrlCAbortsNotExitsTest   忙时 Ctrl+C 只中止不退出
 *   escapeClearsInputOrClosesTest Esc 优先级：关浮层 > 中止 > 清空输入 > 无操作
 */
module ui_interaction {
  pure val OVERLAYS = Set("none", "help", "inspector", "sessions", "config", "model")
  pure val OPEN_TARGETS = Set("help", "inspector", "sessions", "config", "model")

  var overlay: str
  var exitArmed: bool
  var busy: bool
  var hasInput: bool
  var exited: bool
  var aborts: int

  action init = all {
    overlay' = "none",
    exitArmed' = false,
    busy' = false,
    hasInput' = false,
    exited' = false,
    aborts' = 0,
  }

  // ---- 浮层事件（与 XState 状态图一致） ----

  action doOpen(o) = all {
    exited == false,
    overlay == "none",
    OPEN_TARGETS.contains(o),
    overlay' = o,
    exitArmed' = exitArmed,
    busy' = busy,
    hasInput' = hasInput,
    exited' = exited,
    aborts' = aborts,
  }

  /// 非 none 状态下 OPEN 被忽略（模态态屏蔽全局快捷键 / help 优先消费输入）
  action doOpenIgnored(o) = all {
    exited == false,
    overlay != "none",
    OPEN_TARGETS.contains(o),
    overlay' = overlay,
    exitArmed' = exitArmed,
    busy' = busy,
    hasInput' = hasInput,
    exited' = exited,
    aborts' = aborts,
  }

  action closeOverlay = all {
    exited == false,
    overlay != "none",
    overlay' = "none",
    exitArmed' = exitArmed,
    busy' = busy,
    hasInput' = hasInput,
    exited' = exited,
    aborts' = aborts,
  }

  // ---- Esc 决策分支（decideEscape） ----

  action escapeCloseOverlay = all {
    exited == false,
    overlay != "none",
    overlay' = "none",
    exitArmed' = exitArmed,
    busy' = busy,
    hasInput' = hasInput,
    exited' = exited,
    aborts' = aborts,
  }

  action escapeAbort = all {
    exited == false,
    overlay == "none",
    busy,
    overlay' = overlay,
    exitArmed' = exitArmed,
    busy' = busy,
    hasInput' = hasInput,
    exited' = exited,
    aborts' = aborts + 1,
  }

  action escapeClearInput = all {
    exited == false,
    overlay == "none",
    busy == false,
    hasInput,
    overlay' = overlay,
    exitArmed' = exitArmed,
    busy' = busy,
    hasInput' = false,
    exited' = exited,
    aborts' = aborts,
  }

  action escapeNoop = all {
    exited == false,
    overlay == "none",
    busy == false,
    hasInput == false,
    overlay' = overlay,
    exitArmed' = exitArmed,
    busy' = busy,
    hasInput' = hasInput,
    exited' = exited,
    aborts' = aborts,
  }

  // ---- Ctrl+C 决策分支（decideCtrlC） ----

  action ctrlCAbort = all {
    exited == false,
    busy,
    overlay' = overlay,
    exitArmed' = exitArmed,
    busy' = busy,
    hasInput' = hasInput,
    exited' = exited,
    aborts' = aborts + 1,
  }

  action ctrlCClear = all {
    exited == false,
    busy == false,
    overlay == "none",
    hasInput,
    overlay' = overlay,
    exitArmed' = exitArmed,
    busy' = busy,
    hasInput' = false,
    exited' = exited,
    aborts' = aborts,
  }

  action ctrlCArm = all {
    exited == false,
    busy == false,
    not (overlay == "none" and  hasInput),
    exitArmed == false,
    overlay' = overlay,
    exitArmed' = true,
    busy' = busy,
    hasInput' = hasInput,
    exited' = exited,
    aborts' = aborts,
  }

  action ctrlCExit = all {
    exited == false,
    busy == false,
    not (overlay == "none" and  hasInput),
    exitArmed,
    overlay' = overlay,
    exitArmed' = exitArmed,
    busy' = busy,
    hasInput' = hasInput,
    exited' = true,
    aborts' = aborts,
  }

  action exitTimeout = all {
    exited == false,
    exitArmed,
    overlay' = overlay,
    exitArmed' = false,
    busy' = busy,
    hasInput' = hasInput,
    exited' = exited,
    aborts' = aborts,
  }

  // ---- 对话环境动作（输入/轮次状态变化） ----

  action typeInput = all {
    exited == false,
    overlay == "none",
    hasInput == false,
    overlay' = overlay,
    exitArmed' = exitArmed,
    busy' = busy,
    hasInput' = true,
    exited' = exited,
    aborts' = aborts,
  }

  action turnStart = all {
    exited == false,
    busy == false,
    overlay' = overlay,
    exitArmed' = exitArmed,
    busy' = true,
    hasInput' = false,
    exited' = exited,
    aborts' = aborts,
  }

  action turnSettled = all {
    exited == false,
    busy,
    overlay' = overlay,
    exitArmed' = exitArmed,
    busy' = false,
    hasInput' = hasInput,
    exited' = exited,
    aborts' = aborts,
  }

  action step = {
    nondet o = OPEN_TARGETS.oneOf()
    any {
      doOpen(o),
      doOpenIgnored(o),
      closeOverlay,
      escapeCloseOverlay,
      escapeAbort,
      escapeClearInput,
      escapeNoop,
      ctrlCAbort,
      ctrlCClear,
      ctrlCArm,
      ctrlCExit,
      exitTimeout,
      typeInput,
      turnStart,
      turnSettled,
    }
  }

  val inv_UI_overlay_valid = OVERLAYS.contains(overlay)

  /// 退出只可能在非忙、已按过一次且已确认（exitArmed）、且没有待清空输入时发生
  val inv_UI_exit_requires_idle =
    exited implies (busy == false and exitArmed and (overlay != "none" or hasInput == false))

  run openCloseFocusTest = init
    .then(doOpen("inspector"))
    .then(doOpenIgnored("sessions"))
    .then(all {
      assert(overlay == "inspector"),
      overlay' = overlay,
      exitArmed' = exitArmed,
      busy' = busy,
      hasInput' = hasInput,
      exited' = exited,
      aborts' = aborts,
    })
    .then(closeOverlay)
    .then(all {
      assert(overlay == "none"),
      assert(exitArmed == false),
      overlay' = overlay,
      exitArmed' = exitArmed,
      busy' = busy,
      hasInput' = hasInput,
      exited' = exited,
      aborts' = aborts,
    })

  run ctrlCDoublePressExitsTest = init
    .then(ctrlCArm)
    .then(all {
      assert(exitArmed),
      assert(exited == false),
      overlay' = overlay,
      exitArmed' = exitArmed,
      busy' = busy,
      hasInput' = hasInput,
      exited' = exited,
      aborts' = aborts,
    })
    .then(ctrlCExit)
    .then(all {
      assert(exited),
      assert(exitArmed),
      overlay' = overlay,
      exitArmed' = exitArmed,
      busy' = busy,
      hasInput' = hasInput,
      exited' = exited,
      aborts' = aborts,
    })

  run busyCtrlCAbortsNotExitsTest = init
    .then(turnStart)
    .then(ctrlCAbort)
    .then(all {
      assert(busy),
      assert(exited == false),
      assert(aborts == 1),
      overlay' = overlay,
      exitArmed' = exitArmed,
      busy' = busy,
      hasInput' = hasInput,
      exited' = exited,
      aborts' = aborts,
    })
    .then(turnSettled)
    .then(ctrlCArm)
    .then(ctrlCExit)
    .then(all {
      assert(exited),
      assert(aborts == 1),
      overlay' = overlay,
      exitArmed' = exitArmed,
      busy' = busy,
      hasInput' = hasInput,
      exited' = exited,
      aborts' = aborts,
    })

  run escapeClearsInputOrClosesTest = init
    .then(typeInput)
    .then(escapeClearInput)
    .then(all {
      assert(hasInput == false),
      overlay' = overlay,
      exitArmed' = exitArmed,
      busy' = busy,
      hasInput' = hasInput,
      exited' = exited,
      aborts' = aborts,
    })
    .then(doOpen("help"))
    .then(escapeCloseOverlay)
    .then(all {
      assert(overlay == "none"),
      overlay' = overlay,
      exitArmed' = exitArmed,
      busy' = busy,
      hasInput' = hasInput,
      exited' = exited,
      aborts' = aborts,
    })
}
