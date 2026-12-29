import { useCallback, useEffect, useRef, useState } from 'react';
import type { MemorySnippet, StoredMemoryEntry } from '../../context/memory.js';
import {
  probeGatewayContextWindow,
  resolveModelContextWindowSync,
  type ResolvedContextWindow,
} from '../../context/model-limits.js';
import { addCacheUsage, cacheHitPctOfUsage } from '../../llm/cache-metrics.js';
import type { LLMUsage } from '../../llm/provider.js';
import type { ContextInspection, ToolDescriptor } from '../../runtime/agent.js';
import type { SessionSummaryInfo } from '../../session/types.js';
import type { AgentEvent } from '../../types/events.js';
import type { TodoItem } from '../../types/messages.js';
import type { ProfileWizardResult } from '../components/SetupWizard.js';
import {
  createAgentBundle,
  type AgentBundle,
  type CliRuntimeConfig,
  type ConfigProfile,
} from '../config.js';
import { formatFriendlyError } from '../formatters.js';
import {
  deleteEncryptedProfile,
  setActiveEncryptedProfile,
  upsertEncryptedProfile,
} from '../secret-store.js';
import { formatTokens } from '../theme.js';
import {
  createIdleLiveState,
  hydrateSessionHistory,
  type ActiveOverlay,
  type HistoryEntry,
  type InspectorTab,
  type LoopStage,
  type SessionLiveState,
  type ToolRecord,
} from '../types.js';
import { LatestGate } from '../state/latest-gate.js';
import { TurnGate, type StartedTurn } from '../state/turn-gate.js';

export function makeEntryId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function makeNextWindowId(existing: readonly string[]): string {
  let n = 1;
  while (existing.includes(`window-${n}`)) n += 1;
  return `window-${n}`;
}

export interface UseAgentControllerOptions {
  initialConfig: CliRuntimeConfig;
  initialProfiles: readonly ConfigProfile[];
  initialActiveProfileId: string;
  initialSessionId: string;
  initialConfigError?: string;
  clearView: () => void;
  openOverlay: (next: ActiveOverlay) => void;
  setOverlay: (next: ActiveOverlay) => void;
  setInspectorTab: (tab: InspectorTab) => void;
  bumpStaticKey: () => void;
}

export function useAgentController(opts: UseAgentControllerOptions) {
  const {
    initialConfig,
    initialProfiles,
    initialActiveProfileId,
    initialSessionId,
    initialConfigError,
    clearView,
    openOverlay,
    setOverlay,
    setInspectorTab,
    bumpStaticKey,
  } = opts;

  const [config, setConfig] = useState<CliRuntimeConfig>(initialConfig);
  const [contextWindow, setContextWindow] = useState<ResolvedContextWindow>(initialConfig.contextWindow);
  const [profiles, setProfiles] = useState<ConfigProfile[]>(() => [...initialProfiles]);
  const [activeProfileId, setActiveProfileId] = useState(initialActiveProfileId);
  const [bundle, setBundle] = useState<AgentBundle | null>(() =>
    initialConfig.apiKey.trim().length > 0 ? createAgentBundle(initialConfig) : null,
  );

  const [openTabs, setOpenTabs] = useState<string[]>([initialSessionId]);
  const [sessionId, setSessionId] = useState(initialSessionId);
  const [historyBySession, setHistoryBySession] = useState<Record<string, HistoryEntry[]>>({});
  const [liveBySession, setLiveBySession] = useState<Record<string, SessionLiveState>>({});
  const [queuedBySession, setQueuedBySession] = useState<Record<string, string[]>>({});
  const [recalledBySession, setRecalledBySession] = useState<Record<string, MemorySnippet[]>>({});
  const [storedMemories, setStoredMemories] = useState<StoredMemoryEntry[]>([]);
  const [promptHistory, setPromptHistory] = useState<string[]>([]);

  const [sessionsList, setSessionsList] = useState<SessionSummaryInfo[]>([]);
  const [todosList, setTodosList] = useState<TodoItem[]>([]);
  const [inspection, setInspection] = useState<ContextInspection | null>(null);
  const [toolDescriptors, setToolDescriptors] = useState<ToolDescriptor[]>(() =>
    bundle ? bundle.agent.getToolDescriptors() : [],
  );

  const activeSessionRef = useRef(sessionId);
  useEffect(() => {
    activeSessionRef.current = sessionId;
  }, [sessionId]);

  const bundleRef = useRef(bundle);
  useEffect(() => {
    bundleRef.current = bundle;
  }, [bundle]);

  const turnGateRef = useRef<TurnGate>(new TurnGate({ trackHistory: false }));
  const switchGateRef = useRef<LatestGate>(new LatestGate());
  const inspectionGateRef = useRef<LatestGate>(new LatestGate());
  const hubGateRef = useRef<LatestGate>(new LatestGate());
  const hydratedSessionsRef = useRef<Set<string>>(new Set());
  const didInitialLoad = useRef(false);

  const maxSteps = bundle?.agent.getMaxStepsPerTurn() ?? 6;

  const appendSessionEntries = useCallback((targetSession: string, ...entries: HistoryEntry[]) => {
    if (entries.length === 0) return;
    setHistoryBySession((prev) => ({
      ...prev,
      [targetSession]: [...(prev[targetSession] ?? []), ...entries],
    }));
  }, []);

  const updateLiveState = useCallback(
    (targetSession: string, updater: (prev: SessionLiveState) => SessionLiveState) => {
      setLiveBySession((prev) => {
        const current = prev[targetSession] ?? createIdleLiveState(maxSteps);
        const next = updater(current);
        if (Object.is(next, current)) return prev;
        return { ...prev, [targetSession]: next };
      });
    },
    [maxSteps],
  );

  const syncQueue = useCallback((targetSession: string) => {
    const next = turnGateRef.current.queueOf(targetSession);
    setQueuedBySession((prev) => {
      const current = prev[targetSession] ?? [];
      if (current.length === next.length && current.every((item, i) => item === next[i])) return prev;
      return { ...prev, [targetSession]: next };
    });
  }, []);

  const abortAllActiveTurns = useCallback(
    (reason = 'Aborted due to runtime switch') => {
      const currentBundle = bundleRef.current;
      const activeSessions = turnGateRef.current.activeSessionIds();
      turnGateRef.current.abortAll();
      for (const sid of activeSessions) {
        currentBundle?.agent.abortSession(config.userId, sid, reason);
      }
      setQueuedBySession({});
      for (const sid of activeSessions) syncQueue(sid);
    },
    [config.userId, syncQueue],
  );

  const abortActiveSession = useCallback(
    (reason = 'Aborted by caller') => {
      const sid = activeSessionRef.current;
      turnGateRef.current.abort(sid);
      syncQueue(sid);
      bundleRef.current?.agent.abortSession(config.userId, sid, reason);
    },
    [config.userId, syncQueue],
  );

  const refreshInspectionData = useCallback(
    async (targetBundle: AgentBundle | null, targetSession: string) => {
      if (!targetBundle) return;
      const ticket = inspectionGateRef.current.issue();
      try {
        const [ctxInfo, todos, sessions, memories] = await Promise.all([
          targetBundle.agent.inspectContext(config.userId, targetSession),
          targetBundle.agent.getTodos(config.userId, targetSession),
          targetBundle.agent.listSessions(config.userId),
          targetBundle.agent.listMemories(config.userId),
        ]);
        // 旧请求的慢回包不得覆盖更新一次刷新结果。
        if (!inspectionGateRef.current.isCurrent(ticket)) return;
        setToolDescriptors(targetBundle.agent.getToolDescriptors());
        setStoredMemories(memories);
        if (activeSessionRef.current === targetSession) {
          setInspection(ctxInfo);
          setTodosList(todos);
        }
        setSessionsList(sessions);
      } catch {
        // 瞬时读取错误时保留上次可见的统计信息。
      }
    },
    [config.userId],
  );

  const ensureSessionHydrated = useCallback(
    async (targetBundle: AgentBundle, activeConfig: CliRuntimeConfig, targetSession: string) => {
      if (hydratedSessionsRef.current.has(targetSession)) return;
      hydratedSessionsRef.current.add(targetSession);
      const stored = await targetBundle.agent.getHistory(activeConfig.userId, targetSession);
      const hydrated = hydrateSessionHistory(stored);
      setHistoryBySession((prev) => {
        if ((prev[targetSession]?.length ?? 0) > 0) return prev;
        return { ...prev, [targetSession]: hydrated };
      });
    },
    [],
  );

  const switchSession = useCallback(
    async (
      nextSessionId: string,
      switchOpts?: { targetBundle?: AgentBundle; targetConfig?: CliRuntimeConfig; notice?: string },
    ) => {
      const activeBundle = switchOpts?.targetBundle ?? bundle;
      const activeConfig = switchOpts?.targetConfig ?? config;
      if (!activeBundle) return;

      const ticket = switchGateRef.current.issue();
      setOpenTabs((prev) => (prev.includes(nextSessionId) ? prev : [...prev, nextSessionId]));
      await ensureSessionHydrated(activeBundle, activeConfig, nextSessionId);
      // 连点/快速切换时，只有最后一次 switchSession 的慢回包允许落地。
      if (!switchGateRef.current.isCurrent(ticket)) return;

      if (switchOpts?.notice) {
        appendSessionEntries(nextSessionId, {
          id: makeEntryId('notice'),
          kind: 'notice',
          tone: 'info',
          text: switchOpts.notice,
        });
      }

      updateLiveState(nextSessionId, (prev) => (prev.unread ? { ...prev, unread: false } : prev));
      clearView();
      setSessionId(nextSessionId);
      activeSessionRef.current = nextSessionId;
      bumpStaticKey();
      await refreshInspectionData(activeBundle, nextSessionId);
    },
    [appendSessionEntries, bumpStaticKey, bundle, clearView, config, ensureSessionHydrated, refreshInspectionData, updateLiveState],
  );

  useEffect(() => {
    if (!bundle || config.contextBudgetOverride || !config.apiKey.trim()) return;
    let cancelled = false;
    void probeGatewayContextWindow({
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      model: config.model,
    }).then((probed) => {
      if (cancelled || !probed) return;
      bundle.agent.setContextBudget(probed.tokens);
      setContextWindow(probed);
      void refreshInspectionData(bundle, activeSessionRef.current);
    });
    return () => {
      cancelled = true;
    };
  }, [bundle, config.apiKey, config.baseURL, config.contextBudgetOverride, config.model, refreshInspectionData]);

  useEffect(() => {
    if (!didInitialLoad.current && bundle) {
      didInitialLoad.current = true;
      void (async () => {
        const saved = await bundle.agent.listSessions(config.userId);
        const savedIds = saved.map((s) => s.sessionId);
        setSessionsList(saved);
        setOpenTabs((prev) => Array.from(new Set([...prev, ...savedIds])));
        await ensureSessionHydrated(bundle, config, sessionId);
        if (initialConfigError) {
          appendSessionEntries(sessionId, {
            id: makeEntryId('cfg_err'),
            kind: 'notice',
            tone: 'warning',
            text: initialConfigError,
          });
        }
        await refreshInspectionData(bundle, sessionId);
      })();
    }
  }, [appendSessionEntries, bundle, config, ensureSessionHydrated, initialConfigError, refreshInspectionData, sessionId]);

  const runTurn = useCallback(
    async function runOneTurn(turn: StartedTurn, targetSessionId: string, activeBundle: AgentBundle): Promise<void> {
      const prompt = turn.prompt;
      const requestId = turn.requestId;
      const controller = turn.controller;
      const turnGate = turnGateRef.current;

      setPromptHistory((prev) => (prev[prev.length - 1] === prompt ? prev : [...prev.slice(-49), prompt]));
      appendSessionEntries(targetSessionId, {
        id: makeEntryId('user'),
        kind: 'user',
        content: prompt,
        timestamp: new Date().toISOString(),
      });

      const startedAt = Date.now();

      let stepThinking = '';
      let stepContent = '';
      let stepStage: LoopStage = 'decide';
      const turnThinkingChunks: string[] = [];
      let turnTools: ToolRecord[] = [];
      let lastUsage: LLMUsage | undefined;
      let wasAborted = false;
      let flushTimer: ReturnType<typeof setTimeout> | null = null;
      const runtimeMaxSteps = activeBundle.agent.getMaxStepsPerTurn();

      const flushDeltasNow = () => {
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        updateLiveState(targetSessionId, (prev) => ({
          ...prev,
          stage: stepStage,
          thinkingText: stepThinking,
          contentText: stepContent,
        }));
      };

      const scheduleDeltaFlush = () => {
        if (flushTimer) return;
        flushTimer = setTimeout(() => {
          flushTimer = null;
          updateLiveState(targetSessionId, (prev) => ({
            ...prev,
            stage: stepStage,
            thinkingText: stepThinking,
            contentText: stepContent,
          }));
        }, 100);
      };

      updateLiveState(targetSessionId, (prev) => ({
        ...prev,
        isBusy: true,
        turnStartMs: startedAt,
        step: 1,
        maxSteps: runtimeMaxSteps,
        stage: 'input',
        thinkingText: '',
        tools: [],
        contentText: '',
        unread: false,
      }));

      setRecalledBySession((prev) => ({ ...prev, [targetSessionId]: [] }));

      const onEvent = (event: AgentEvent) => {
        // 旧请求（已结束/已中止/被新请求替换）的迟到事件一律丢弃，不能串台到当前 UI。
        if (!turnGate.acceptsEvent(targetSessionId, requestId)) return;
        switch (event.type) {
          case 'memory_recalled':
            setRecalledBySession((prev) => ({ ...prev, [targetSessionId]: event.snippets }));
            break;
          case 'steering_injected':
            flushDeltasNow();
            appendSessionEntries(targetSessionId, {
              id: makeEntryId('steer'),
              kind: 'steering',
              messages: event.messages,
            });
            break;
          case 'llm_request':
            if (event.step > 1 && stepThinking.trim()) turnThinkingChunks.push(stepThinking.trim());
            stepThinking = '';
            stepContent = '';
            stepStage = 'decide';
            if (flushTimer) {
              clearTimeout(flushTimer);
              flushTimer = null;
            }
            updateLiveState(targetSessionId, (prev) => ({
              ...prev,
              step: event.step,
              stage: 'decide',
              thinkingText: '',
              contentText: '',
            }));
            break;
          case 'llm_response': {
            const pct = cacheHitPctOfUsage(event.usage);
            updateLiveState(targetSessionId, (prev) => ({
              ...prev,
              cacheTotals: addCacheUsage(prev.cacheTotals, event.usage),
              ...(pct !== undefined ? { lastCacheHitPct: pct } : {}),
            }));
            break;
          }
          case 'thinking_delta':
            stepThinking += event.delta;
            scheduleDeltaFlush();
            break;
          case 'content_delta':
            stepStage = 'converge';
            stepContent += event.delta;
            scheduleDeltaFlush();
            break;
          case 'thinking':
            if (!stepThinking.trim() && event.text.trim()) {
              stepThinking = event.text;
              flushDeltasNow();
            }
            break;
          case 'tool_call': {
            stepStage = 'tools';
            flushDeltasNow();
            const rec: ToolRecord = {
              id: event.toolCallId,
              toolName: event.toolName,
              rawArguments: event.rawArguments,
              status: 'running',
            };
            turnTools = [...turnTools, rec];
            updateLiveState(targetSessionId, (prev) => ({ ...prev, stage: 'tools', tools: [...turnTools] }));
            break;
          }
          case 'tool_result':
            turnTools = turnTools.map((t) =>
              t.id === event.toolCallId
                ? {
                    ...t,
                    status: event.ok ? 'ok' : 'error',
                    durationMs: event.durationMs,
                    truncated: event.truncated,
                    replayed: event.replayed,
                    errorCode: event.errorCode,
                    preview: event.preview,
                  }
                : t,
            );
            updateLiveState(targetSessionId, (prev) => ({ ...prev, tools: [...turnTools] }));
            break;
          case 'compaction':
            appendSessionEntries(targetSessionId, {
              id: makeEntryId('compact'),
              kind: 'compaction',
              strategy: event.strategy,
              compactedCount: event.compactedMessages,
              tokensBefore: event.tokensBefore,
              tokensAfter: event.tokensAfter,
              preservedTodos: event.preservedTodos,
              summary: event.summary,
            });
            break;
          case 'assistant_message':
            flushDeltasNow();
            if (event.usage) {
              lastUsage = event.usage;
              if (event.usage.promptTokens && event.usage.cachedTokens !== undefined) {
                const hit = Math.round((event.usage.cachedTokens / event.usage.promptTokens) * 100);
                updateLiveState(targetSessionId, (prev) => ({ ...prev, lastCacheHitPct: hit }));
              }
            }
            break;
          default:
            break;
        }
      };

      try {
        const result = await activeBundle.agent.runTurn({
          userId: config.userId,
          sessionId: targetSessionId,
          input: prompt,
          signal: controller.signal,
          onEvent,
          consumeSteering: () => {
            const pending = turnGate.consumeSteering(targetSessionId);
            if (pending.length === 0) return [];
            syncQueue(targetSessionId);
            return pending;
          },
        });

        // 已中止/已失去所有权的轮次即使 resolve 也不能回写历史。
        if (!turnGate.acceptsEvent(targetSessionId, requestId)) return;
        flushDeltasNow();
        const flushed: HistoryEntry[] = [];
        const allThinking = [...turnThinkingChunks];
        if (stepThinking.trim()) allThinking.push(stepThinking.trim());
        if (allThinking.length > 0) {
          flushed.push({
            id: makeEntryId('think'),
            kind: 'thinking',
            text: allThinking.join('\n\n'),
            durationMs: result.totalDurationMs,
          });
        }
        for (const tool of turnTools) {
          flushed.push({
            id: makeEntryId('tool'),
            kind: 'tool',
            tool: { ...tool, status: tool.status === 'running' ? 'error' : tool.status },
          });
        }
        flushed.push({
          id: makeEntryId('asst'),
          kind: 'assistant',
          content: result.finalAnswer,
          steps: result.steps,
          durationMs: result.totalDurationMs,
          usage: lastUsage,
        });
        if (result.status === 'max_steps') {
          flushed.push({
            id: makeEntryId('notice'),
            kind: 'notice',
            tone: 'warning',
            text: '本轮工具调用次数已达上限，以上是当前整理的结果。',
          });
        }
        appendSessionEntries(targetSessionId, ...flushed);
      } catch (err) {
        if (turnGate.acceptsEvent(targetSessionId, requestId)) {
          flushDeltasNow();
          const flushed: HistoryEntry[] = [];
          for (const tool of turnTools) {
            flushed.push({
              id: makeEntryId('tool'),
              kind: 'tool',
              tool: {
                ...tool,
                status: tool.status === 'running' ? 'error' : tool.status,
                errorCode: tool.status === 'running' ? 'ABORTED' : tool.errorCode,
              },
            });
          }
          const message = err instanceof Error ? err.message : String(err);
          if (controller.signal.aborted || /abort/i.test(message)) {
            wasAborted = true;
            flushed.push({
              id: makeEntryId('abort'),
              kind: 'notice',
              tone: 'warning',
              text: '已中断本轮回复。',
            });
          } else {
            flushed.push({
              id: makeEntryId('err'),
              kind: 'notice',
              tone: 'error',
              text: formatFriendlyError(message),
            });
          }
          appendSessionEntries(targetSessionId, ...flushed);
        } else if (controller.signal.aborted || /abort/i.test(err instanceof Error ? err.message : String(err))) {
          wasAborted = true;
        }
      } finally {
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        const abortedNow = wasAborted || controller.signal.aborted;
        const finish = turnGate.finish(targetSessionId, requestId, abortedNow);
        if (finish.owned) {
          syncQueue(targetSessionId);
          const isViewing = activeSessionRef.current === targetSessionId;
          if (finish.next) {
            const next = finish.next;
            updateLiveState(targetSessionId, (prev) => ({
              ...prev,
              isBusy: true,
              turnStartMs: Date.now(),
              step: 1,
              maxSteps: activeBundle.agent.getMaxStepsPerTurn(),
              stage: 'input',
              thinkingText: '',
              tools: [],
              contentText: '',
              unread: isViewing ? false : prev.unread,
            }));
            await refreshInspectionData(activeBundle, targetSessionId);
            if (bundleRef.current === activeBundle) {
              void runOneTurn(
                { kind: 'started', requestId: next.requestId, controller: next.controller, prompt: next.prompt },
                targetSessionId,
                activeBundle,
              );
            } else {
              turnGate.finish(targetSessionId, next.requestId, true);
            }
          } else {
            updateLiveState(targetSessionId, (prev) => ({
              ...prev,
              isBusy: false,
              thinkingText: '',
              tools: [],
              contentText: '',
              unread: !isViewing,
            }));
            await refreshInspectionData(activeBundle, targetSessionId);
          }
        }
      }
    },
    [appendSessionEntries, config.userId, refreshInspectionData, syncQueue, updateLiveState],
  );

  const runUserPrompt = useCallback(
    async (rawInput: string, targetSessionId = activeSessionRef.current) => {
      const prompt = rawInput.trim();
      const activeBundle = bundleRef.current;
      if (!prompt || !activeBundle) return;
      const admission = turnGateRef.current.submit(targetSessionId, prompt);
      syncQueue(targetSessionId);
      // 忙时只入队，不并发发起第二个请求（单在飞 + FIFO 队列由 TurnGate 保证）。
      if (admission.kind !== 'started') return;
      await runTurn(admission, targetSessionId, activeBundle);
    },
    [runTurn, syncQueue],
  );

  const compactCurrentSession = useCallback(async () => {
    const activeBundle = bundleRef.current;
    if (!activeBundle) return;
    const targetSid = activeSessionRef.current;
    try {
      const cmp = await activeBundle.agent.compactSessionNow(config.userId, targetSid);
      if (!cmp) {
        appendSessionEntries(targetSid, {
          id: makeEntryId('notice'),
          kind: 'notice',
          tone: 'info',
          text: '当前对话还不多，暂无需压缩。',
        });
      } else {
        const todos = await activeBundle.agent.getTodos(config.userId, targetSid);
        appendSessionEntries(targetSid, {
          id: makeEntryId('compact'),
          kind: 'compaction',
          strategy: cmp.strategy,
          compactedCount: cmp.compactedCount,
          tokensBefore: cmp.tokensBefore,
          tokensAfter: cmp.tokensAfter,
          preservedTodos: todos.filter((t) => t.status === 'open').length,
          summary: cmp.summary,
        });
        await refreshInspectionData(activeBundle, targetSid);
      }
    } catch (err) {
      appendSessionEntries(targetSid, {
        id: makeEntryId('notice'),
        kind: 'notice',
        tone: 'error',
        text: formatFriendlyError(err instanceof Error ? err.message : String(err)),
      });
    }
  }, [appendSessionEntries, config.userId, refreshInspectionData]);

  const openInspectorAt = useCallback(
    async (tab: InspectorTab) => {
      if (!bundle) {
        openOverlay('config');
        return;
      }
      setInspectorTab(tab);
      openOverlay('inspector');
      void refreshInspectionData(bundle, activeSessionRef.current);
    },
    [bundle, openOverlay, refreshInspectionData, setInspectorTab],
  );

  const openSessionHub = useCallback(() => {
    if (!bundle) return;
    const ticket = hubGateRef.current.issue();
    void bundle.agent.listSessions(config.userId).then((list) => {
      if (!hubGateRef.current.isCurrent(ticket)) return;
      setSessionsList(list);
      clearView();
      setOverlay('sessions');
    });
  }, [bundle, clearView, config.userId, setOverlay]);

  const showTodosInline = useCallback(async () => {
    if (!bundle) return;
    const todos = await bundle.agent.getTodos(config.userId, sessionId);
    setTodosList(todos);
    if (todos.length === 0) {
      appendSessionEntries(sessionId, {
        id: makeEntryId('todos'),
        kind: 'notice',
        tone: 'info',
        text: `「${sessionId}」窗口暂无待办。`,
      });
      return;
    }
    const lines = todos.map((t) => `- [${t.status === 'done' ? 'x' : ' '}] **${t.id}** ${t.title}`);
    appendSessionEntries(sessionId, {
      id: makeEntryId('todos'),
      kind: 'assistant',
      content: `**当前窗口待办（${sessionId}）**\n\n${lines.join('\n')}`,
    });
  }, [appendSessionEntries, bundle, config.userId, sessionId]);

  const swapBundle = useCallback(
    (nextConfig: CliRuntimeConfig, resolvedWindow: ResolvedContextWindow): AgentBundle => {
      // 先中止旧锁管理器上的所有活跃轮次，再关闭旧的 SQLite 句柄。
      abortAllActiveTurns('Aborted due to model/profile switch');
      const prevBundle = bundleRef.current;
      const nextBundle = createAgentBundle(nextConfig);
      bundleRef.current = nextBundle;
      setContextWindow(resolvedWindow);
      setConfig(nextConfig);
      setBundle(nextBundle);
      setToolDescriptors(nextBundle.agent.getToolDescriptors());
      setOverlay('none');
      if (prevBundle) {
        try {
          prevBundle.close();
        } catch {
          // 清理阶段忽略关闭错误。
        }
      }
      return nextBundle;
    },
    [abortAllActiveTurns, setOverlay],
  );

  useEffect(() => {
    return () => {
      try {
        bundleRef.current?.close();
      } catch {
        // 卸载时忽略关闭错误。
      }
    };
  }, []);

  const applyProfile = useCallback(
    async (profile: ConfigProfile, nextProfiles: ConfigProfile[], noticeText: string) => {
      const resolvedWindow = resolveModelContextWindowSync({
        model: profile.model,
        baseURL: profile.baseURL.trim() || undefined,
        overrideTokens: config.contextBudgetOverride,
      });
      const nextConfig: CliRuntimeConfig = {
        ...config,
        apiKey: profile.apiKey,
        baseURL: profile.baseURL.trim() || undefined,
        model: profile.model,
        contextBudget: resolvedWindow.tokens,
        contextWindow: resolvedWindow,
        profileName: profile.name,
      };
      const nextBundle = swapBundle(nextConfig, resolvedWindow);
      setProfiles(nextProfiles);
      setActiveProfileId(profile.id);
      didInitialLoad.current = true;
      await switchSession(sessionId, { targetBundle: nextBundle, targetConfig: nextConfig, notice: noticeText });
    },
    [config, sessionId, swapBundle, switchSession],
  );

  const handleSelectModel = useCallback(
    async (nextModel: string, contextTokens?: number) => {
      const resolvedWindow =
        contextTokens && !config.contextBudgetOverride
          ? { tokens: contextTokens, source: 'api' as const, label: '网关自动识别' }
          : resolveModelContextWindowSync({
              model: nextModel,
              baseURL: config.baseURL,
              overrideTokens: config.contextBudgetOverride,
            });
      const nextConfig: CliRuntimeConfig = {
        ...config,
        model: nextModel,
        contextBudget: resolvedWindow.tokens,
        contextWindow: resolvedWindow,
      };
      const nextBundle = swapBundle(nextConfig, resolvedWindow);

      const activeProf = profiles.find((p) => p.id === activeProfileId);
      if (activeProf) {
        try {
          const updated = upsertEncryptedProfile(config.dataDir, {
            ...activeProf,
            model: nextModel,
            updatedAt: new Date().toISOString(),
          });
          setProfiles(updated.profiles);
        } catch {
          // 切换模型期间属于非致命错误。
        }
      }

      clearView();
      bumpStaticKey();
      appendSessionEntries(sessionId, {
        id: makeEntryId('model'),
        kind: 'notice',
        tone: 'success',
        text: `已切换模型为 ${nextModel}（${formatTokens(resolvedWindow.tokens)} 上下文）`,
      });
      await refreshInspectionData(nextBundle, sessionId);
    },
    [activeProfileId, appendSessionEntries, bumpStaticKey, clearView, config, profiles, refreshInspectionData, sessionId, swapBundle],
  );

  const handleCreateProfile = useCallback(
    async (result: ProfileWizardResult) => {
      let nextProfiles: ConfigProfile[];
      let note: string;
      if (result.saveEncrypted) {
        try {
          const updated = upsertEncryptedProfile(config.dataDir, result.profile);
          nextProfiles = updated.profiles;
          note = `已切换至「${result.profile.name}」（加密保存于 data/config.enc.json）`;
        } catch (err) {
          nextProfiles = [...profiles.filter((p) => p.id !== result.profile.id), result.profile];
          note = `已切换至「${result.profile.name}」，但加密保存失败：${err instanceof Error ? err.message : String(err)}`;
        }
      } else {
        nextProfiles = [...profiles.filter((p) => p.id !== result.profile.id), result.profile];
        note = `已切换至「${result.profile.name}」（仅本次会话生效）`;
      }
      await applyProfile(result.profile, nextProfiles, note);
    },
    [applyProfile, config.dataDir, profiles],
  );

  const handleSelectProfile = useCallback(
    async (profileId: string) => {
      const target = profiles.find((p) => p.id === profileId);
      if (!target) return;
      try {
        setActiveEncryptedProfile(config.dataDir, profileId);
      } catch {
        // 非致命错误。
      }
      await applyProfile(target, profiles, `已切换到配置「${target.name}」`);
    },
    [applyProfile, config.dataDir, profiles],
  );

  const handleDeleteProfile = useCallback(
    (profileId: string) => {
      try {
        const updated = deleteEncryptedProfile(config.dataDir, profileId);
        if (updated) {
          setProfiles(updated.profiles);
          setActiveProfileId(updated.activeProfileId);
        }
      } catch {
        setProfiles((prev) => prev.filter((p) => p.id !== profileId));
      }
    },
    [config.dataDir],
  );

  const handleRenameSession = useCallback(
    async (oldId: string, newId: string) => {
      if (!bundle || oldId === newId) return;
      try {
        await bundle.agent.renameSession(config.userId, oldId, newId);
        setOpenTabs((prev) => prev.map((t) => (t === oldId ? newId : t)));
        setHistoryBySession((prev) => {
          const next = { ...prev };
          if (next[oldId]) {
            next[newId] = next[oldId]!;
            delete next[oldId];
          }
          return next;
        });
        setLiveBySession((prev) => {
          const next = { ...prev };
          if (next[oldId]) {
            next[newId] = next[oldId]!;
            delete next[oldId];
          }
          return next;
        });
        setRecalledBySession((prev) => {
          const next = { ...prev };
          if (next[oldId]) {
            next[newId] = next[oldId]!;
            delete next[oldId];
          }
          return next;
        });
        turnGateRef.current.rename(oldId, newId);
        setQueuedBySession((prev) => {
          const next = { ...prev };
          if (next[oldId]) {
            next[newId] = next[oldId]!;
            delete next[oldId];
          }
          return next;
        });
        if (hydratedSessionsRef.current.has(oldId)) {
          hydratedSessionsRef.current.delete(oldId);
          hydratedSessionsRef.current.add(newId);
        }
        if (activeSessionRef.current === oldId) {
          activeSessionRef.current = newId;
          setSessionId(newId);
          clearView();
          bumpStaticKey();
        }
        await refreshInspectionData(bundle, activeSessionRef.current);
      } catch (err) {
        appendSessionEntries(activeSessionRef.current, {
          id: makeEntryId('err'),
          kind: 'notice',
          tone: 'error',
          text: `重命名失败：${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    [appendSessionEntries, bumpStaticKey, bundle, clearView, config.userId, refreshInspectionData],
  );

  const handleDeleteSession = useCallback(
    async (targetId: string) => {
      if (!bundle) return;
      try {
        await bundle.agent.deleteSession(config.userId, targetId);
        hydratedSessionsRef.current.delete(targetId);
        turnGateRef.current.delete(targetId);
        setQueuedBySession((prev) => {
          const next = { ...prev };
          delete next[targetId];
          return next;
        });
        setRecalledBySession((prev) => {
          const next = { ...prev };
          delete next[targetId];
          return next;
        });
        setHistoryBySession((prev) => {
          const next = { ...prev };
          delete next[targetId];
          return next;
        });
        setLiveBySession((prev) => {
          const next = { ...prev };
          delete next[targetId];
          return next;
        });
        const remainingTabs = openTabs.filter((t) => t !== targetId);
        const nextTabs = remainingTabs.length > 0 ? remainingTabs : ['window-1'];
        setOpenTabs(nextTabs);
        if (activeSessionRef.current === targetId) {
          setOverlay('none');
          await switchSession(nextTabs[0]!);
        } else {
          await refreshInspectionData(bundle, activeSessionRef.current);
        }
      } catch (err) {
        appendSessionEntries(activeSessionRef.current, {
          id: makeEntryId('err'),
          kind: 'notice',
          tone: 'error',
          text: `删除失败：${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    [appendSessionEntries, bundle, config.userId, openTabs, refreshInspectionData, setOverlay, switchSession],
  );

  const addMemoryEntry = useCallback(
    async (content: string) => {
      if (!bundle) return;
      await bundle.agent.addMemory(config.userId, content, 'manual', sessionId);
      await refreshInspectionData(bundle, sessionId);
    },
    [bundle, config.userId, refreshInspectionData, sessionId],
  );

  const deleteMemoryEntry = useCallback(
    async (id: string) => {
      if (!bundle) return;
      await bundle.agent.removeMemory(config.userId, id);
      await refreshInspectionData(bundle, sessionId);
    },
    [bundle, config.userId, refreshInspectionData, sessionId],
  );

  const clearCurrentHistory = useCallback(() => {
    clearView();
    setHistoryBySession((prev) => ({ ...prev, [sessionId]: [] }));
    bumpStaticKey();
  }, [bumpStaticKey, clearView, sessionId]);

  const queueOrRunPrompt = useCallback(
    (trimmed: string) => {
      void runUserPrompt(trimmed, activeSessionRef.current);
    },
    [runUserPrompt],
  );

  return {
    config,
    contextWindow,
    profiles,
    activeProfileId,
    bundle,
    openTabs,
    sessionId,
    historyBySession,
    liveBySession,
    queuedBySession,
    recalledBySession,
    storedMemories,
    promptHistory,
    sessionsList,
    todosList,
    inspection,
    toolDescriptors,
    maxSteps,
    activeHistory: historyBySession[sessionId] ?? [],
    activeLive: liveBySession[sessionId] ?? createIdleLiveState(maxSteps),
    activeQueue: queuedBySession[sessionId] ?? [],
    activeRecalled: recalledBySession[sessionId] ?? [],
    traceSpans: bundle ? bundle.agent.getTraceSpans(sessionId, config.userId) : [],
    appendSessionEntries,
    switchSession,
    runUserPrompt,
    queueOrRunPrompt,
    compactCurrentSession,
    openInspectorAt,
    openSessionHub,
    showTodosInline,
    handleSelectModel,
    handleCreateProfile,
    handleSelectProfile,
    handleDeleteProfile,
    handleRenameSession,
    handleDeleteSession,
    addMemoryEntry,
    deleteMemoryEntry,
    clearCurrentHistory,
    abortActiveSession,
  };
}
