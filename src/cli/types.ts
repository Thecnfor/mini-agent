import type { CacheUsageTotals } from '../llm/cache-metrics.js';
import type { LLMUsage } from '../llm/provider.js';
import type { StoredMessage } from '../types/messages.js';

export interface ToolRecord {
  id: string;
  toolName: string;
  rawArguments: string;
  status: 'running' | 'ok' | 'error';
  durationMs?: number;
  errorCode?: string;
  truncated?: boolean;
  replayed?: boolean;
  preview?: string;
}

export type LoopStage = 'input' | 'decide' | 'tools' | 'converge';

export type InspectorTab = 'context' | 'tools' | 'trace' | 'memory';

export type ActiveOverlay = 'none' | 'inspector' | 'sessions' | 'help' | 'config' | 'model';

export interface SessionLiveState {
  isBusy: boolean;
  turnStartMs: number;
  step: number;
  maxSteps: number;
  stage: LoopStage;
  thinkingText: string;
  tools: ToolRecord[];
  contentText: string;
  unread: boolean;
  /** 当前会话累计的 LLM 调用与缓存统计（覆盖工具循环中间步）。 */
  cacheTotals?: CacheUsageTotals;
  /** 最近一次 LLM 调用的单步缓存命中率，保留用于兼容展示。 */
  lastCacheHitPct?: number;
}

export function createIdleLiveState(maxSteps = 6): SessionLiveState {
  return {
    isBusy: false,
    turnStartMs: 0,
    step: 1,
    maxSteps,
    stage: 'input',
    thinkingText: '',
    tools: [],
    contentText: '',
    unread: false,
  };
}

export type HistoryEntry =
  | {
      id: string;
      kind: 'user';
      content: string;
      timestamp: string;
    }
  | {
      id: string;
      kind: 'thinking';
      text: string;
      durationMs?: number;
    }
  | {
      id: string;
      kind: 'tool';
      tool: ToolRecord;
    }
  | {
      id: string;
      kind: 'assistant';
      content: string;
      steps?: number;
      durationMs?: number;
      usage?: LLMUsage;
    }
  | {
      id: string;
      kind: 'compaction';
      strategy: 'mask_checkpoint' | 'llm' | 'rule_fallback';
      compactedCount: number;
      tokensBefore: number;
      tokensAfter: number;
      preservedTodos: number;
      summary: string;
    }
  | {
      id: string;
      kind: 'steering';
      messages: string[];
    }
  | {
      id: string;
      kind: 'notice';
      tone: 'info' | 'success' | 'warning' | 'error';
      text: string;
    };

export function hydrateSessionHistory(messages: readonly StoredMessage[]): HistoryEntry[] {
  const entries: HistoryEntry[] = [];
  const toolResultById = new Map<string, Extract<StoredMessage, { role: 'tool' }>>();

  for (const msg of messages) {
    if (msg.role === 'tool') {
      toolResultById.set(msg.toolCallId, msg);
    }
  }

  for (const msg of messages) {
    if (msg.role === 'user') {
      entries.push({
        id: `hist_${msg.id}`,
        kind: 'user',
        content: msg.content,
        timestamp: msg.timestamp,
      });
    } else if (msg.role === 'assistant') {
      if (msg.thinking) {
        entries.push({
          id: `hist_think_${msg.id}`,
          kind: 'thinking',
          text: msg.thinking,
        });
      }
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        for (const tc of msg.toolCalls) {
          const result = toolResultById.get(tc.id);
          entries.push({
            id: `hist_tool_${msg.id}_${tc.id}`,
            kind: 'tool',
            tool: {
              id: tc.id,
              toolName: tc.name,
              rawArguments: tc.arguments,
              status: result ? (result.ok ? 'ok' : 'error') : 'error',
              errorCode: result ? result.errorCode : 'INTERRUPTED',
              truncated: result?.truncated,
              replayed: result?.replayed,
              preview: result
                ? result.content.replace(/\s+/g, ' ').slice(0, 140)
                : 'Tool execution was interrupted before completing.',
            },
          });
        }
      }
      if (msg.content.trim().length > 0) {
        entries.push({
          id: `hist_${msg.id}`,
          kind: 'assistant',
          content: msg.content,
        });
      }
    }
  }

  return entries;
}
