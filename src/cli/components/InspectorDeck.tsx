import { Badge, ProgressBar, StatusMessage, TextInput } from '@inkjs/ui';
import { Box, Text, useInput } from 'ink';
import { useState } from 'react';
import type { MemorySnippet, MemorySource, StoredMemoryEntry } from '../../context/memory.js';
import { cacheHitPct as calcCacheHitPct, cacheMissTokens, type CacheUsageTotals } from '../../llm/cache-metrics.js';
import type { ContextInspection, ToolDescriptor } from '../../runtime/agent.js';
import type { TraceSpan } from '../../trace/types.js';
import {
  formatDuration,
  formatRelativeAge,
  formatTime,
  formatTokens,
  GLYPHS,
  THEME,
  truncateText,
} from '../theme.js';
import type { InspectorTab } from '../types.js';
import { formatFriendlyError } from '../formatters.js';
import { ClickableBox } from './ClickableBox.js';

const TABS: ReadonlyArray<{ id: InspectorTab; key: string; label: string }> = [
  { id: 'context', key: '1', label: '上下文' },
  { id: 'tools', key: '2', label: '工具' },
  { id: 'trace', key: '3', label: '链路' },
  { id: 'memory', key: '4', label: '记忆' },
];

function memorySourceBadge(source: string): { label: string; color: 'cyan' | 'yellow' | 'green' | 'magenta' } {
  switch (source as MemorySource) {
    case 'preference':
      return { label: '偏好', color: 'cyan' };
    case 'compaction':
      return { label: '上下文压缩', color: 'yellow' };
    case 'manual':
      return { label: '手动', color: 'green' };
    default:
      return { label: '事实', color: 'magenta' };
  }
}

export interface InspectorDeckProps {
  activeTab: InspectorTab;
  onChangeTab: (tab: InspectorTab) => void;
  sessionId: string;
  contextWindowSourceLabel?: string;
  inspection: ContextInspection | null;
  cacheHitPct?: number;
  cacheTotals?: CacheUsageTotals;
  tools: readonly ToolDescriptor[];
  spans: readonly TraceSpan[];
  lastRecalledMemories: readonly MemorySnippet[];
  storedMemories: readonly StoredMemoryEntry[];
  onCompactNow: () => void;
  onAddMemory: (content: string) => void;
  onDeleteMemory: (id: string) => void;
  onClose: () => void;
  columns: number;
}

function spanLabel(kind: TraceSpan['kind']): string {
  switch (kind) {
    case 'llm_call':
      return '模型决策';
    case 'tool_call':
      return '工具调用';
    case 'thinking':
      return '思考链';
    case 'compaction':
      return '上下文压缩';
    case 'turn_summary':
      return '轮次完成';
    case 'error':
      return '异常';
  }
}

function spanColor(kind: TraceSpan['kind']): string {
  switch (kind) {
    case 'llm_call':
      return THEME.sky;
    case 'tool_call':
      return THEME.accent;
    case 'thinking':
      return THEME.textMuted;
    case 'compaction':
      return THEME.warning;
    case 'turn_summary':
      return THEME.sage;
    case 'error':
      return THEME.coral;
  }
}

function spanDuration(span: TraceSpan): number {
  if (span.kind === 'llm_call') return span.latencyMs;
  if (span.kind === 'tool_call') return span.durationMs;
  if (span.kind === 'turn_summary') return span.totalDurationMs;
  return 0;
}

function turnStatusLabel(status: string): string {
  switch (status) {
    case 'completed':
      return '完成';
    case 'max_steps':
      return '达最大轮次';
    case 'aborted':
      return '已中断';
    case 'error':
      return '异常';
    default:
      return status;
  }
}

function spanNote(span: TraceSpan): string {
  switch (span.kind) {
    case 'llm_call': {
      const cache =
        span.usage?.promptTokens && span.usage.cachedTokens
          ? ` · 缓存 ${Math.round((span.usage.cachedTokens / span.usage.promptTokens) * 100)}%`
          : '';
      return `第${span.step}步 ${span.model}${cache}`;
    }
    case 'tool_call':
      return `第${span.step}步 ${span.toolName} ${span.ok ? '成功' : span.errorCode ?? '失败'}`;
    case 'thinking':
      return `第${span.step}步 ${truncateText(span.text, 44)}`;
    case 'compaction':
      return `${span.tokensBefore} → ${span.tokensAfter} tok（${span.compactedMessages} 条）`;
    case 'turn_summary':
      return `${turnStatusLabel(span.status)} · 共 ${span.steps} 步`;
    case 'error':
      return truncateText(formatFriendlyError(span.message), 48);
  }
}

export function InspectorDeck({
  activeTab,
  onChangeTab,
  sessionId,
  contextWindowSourceLabel,
  inspection,
  cacheHitPct,
  cacheTotals,
  tools,
  spans,
  lastRecalledMemories,
  storedMemories,
  onCompactNow,
  onAddMemory,
  onDeleteMemory,
  onClose,
  columns,
}: InspectorDeckProps) {
  const [toolIdx, setToolIdx] = useState(0);
  const [traceIdx, setTraceIdx] = useState(0);
  const [traceExpanded, setTraceExpanded] = useState(false);
  const [memoryIdx, setMemoryIdx] = useState(0);
  const [addingMemory, setAddingMemory] = useState(false);

  const recentSpans = spans.slice(-10).reverse();
  const maxSpanMs = Math.max(100, ...recentSpans.map(spanDuration));
  const barWidth = Math.max(24, Math.min(44, columns - 34));

  useInput((input, key) => {
    if (activeTab === 'memory' && addingMemory) {
      if (key.escape) setAddingMemory(false);
      return;
    }

    if (key.escape || (key.ctrl && input === 'o')) {
      onClose();
      return;
    }

    const tabByKey = TABS.find((t) => t.key === input);
    if (tabByKey) {
      onChangeTab(tabByKey.id);
      return;
    }
    if (key.leftArrow) {
      const idx = TABS.findIndex((t) => t.id === activeTab);
      onChangeTab(TABS[(idx - 1 + TABS.length) % TABS.length]!.id);
      return;
    }
    if (key.rightArrow) {
      const idx = TABS.findIndex((t) => t.id === activeTab);
      onChangeTab(TABS[(idx + 1) % TABS.length]!.id);
      return;
    }

    if (activeTab === 'context') {
      if (input === 'c' || input === 'C') onCompactNow();
      return;
    }

    if (activeTab === 'tools' && tools.length > 0) {
      if (key.upArrow) setToolIdx((prev) => (prev - 1 + tools.length) % tools.length);
      if (key.downArrow) setToolIdx((prev) => (prev + 1) % tools.length);
      return;
    }

    if (activeTab === 'trace' && recentSpans.length > 0) {
      if (key.upArrow) setTraceIdx((prev) => (prev - 1 + recentSpans.length) % recentSpans.length);
      if (key.downArrow) setTraceIdx((prev) => (prev + 1) % recentSpans.length);
      if (key.return) setTraceExpanded((prev) => !prev);
      return;
    }

    if (activeTab === 'memory') {
      if (input === 'a' || input === 'A') {
        setAddingMemory(true);
        return;
      }
      if (storedMemories.length === 0) return;
      const clamped = Math.min(memoryIdx, storedMemories.length - 1);
      if (key.upArrow) setMemoryIdx((clamped - 1 + storedMemories.length) % storedMemories.length);
      if (key.downArrow) setMemoryIdx((clamped + 1) % storedMemories.length);
      if (input === 'd' || input === 'D') {
        const target = storedMemories[clamped];
        if (target) {
          onDeleteMemory(target.id);
          setMemoryIdx((prev) => Math.max(0, Math.min(prev, storedMemories.length - 2)));
        }
      }
    }
  });

  const toolStats = new Map<string, { calls: number; failures: number }>();
  for (const s of spans) {
    if (s.kind !== 'tool_call') continue;
    const cur = toolStats.get(s.toolName) ?? { calls: 0, failures: 0 };
    cur.calls += 1;
    if (!s.ok) cur.failures += 1;
    toolStats.set(s.toolName, cur);
  }

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={THEME.accent} paddingX={2} paddingY={1}>
      <Box justifyContent="space-between" marginBottom={1}>
        <Box gap={2}>
          <Text color={THEME.accent} bold>
            {GLYPHS.brand} 仪表盘 · {sessionId}
          </Text>
          <Text color={THEME.surfaceDim}>{GLYPHS.rail}</Text>
          {TABS.map((tab) => {
            const active = tab.id === activeTab;
            return (
              <ClickableBox
                key={tab.id}
                paddingX={1}
                backgroundColor={active ? THEME.border : undefined}
                hoverBackgroundColor={THEME.border}
                onClick={() => onChangeTab(tab.id)}
              >
                {(hovered) => (
                  <Text
                    color={active ? THEME.accent : hovered ? THEME.text : THEME.textDim}
                    bold={active || hovered}
                    underline={active || hovered}
                  >
                    {tab.key}:{tab.label}
                  </Text>
                )}
              </ClickableBox>
            );
          })}
        </Box>
        <ClickableBox paddingX={1} hoverBackgroundColor={THEME.border} onClick={onClose}>
          {(hovered) => (
            <Text color={hovered ? THEME.accent : THEME.textDim} bold={hovered}>
              ←→ / 1-4 · Esc 关闭
            </Text>
          )}
        </ClickableBox>
      </Box>

      {/* 页签 1：上下文与缓存 */}
      {activeTab === 'context' ? (
        inspection ? (
          <Box flexDirection="column">
            {(() => {
              const budget = Math.max(1, inspection.contextBudgetTokens);
              const pct = Math.min(100, Math.round((inspection.totalEstimatedTokens / budget) * 100));
              const layers = [
                { label: '系统提示词（锁定前缀）', tokens: inspection.systemTokens, tag: '稳定' },
                {
                  label: '工具定义（字典序冻结）',
                  tokens: inspection.toolsTokens,
                  tag: inspection.frozenPrefixStable ? '已冻结' : '可变',
                },
                {
                  label: '压缩摘要检查点',
                  tokens: inspection.summaryTokens,
                  tag: inspection.hasCompaction ? `${inspection.compactedCount ?? 0} 条已归档` : '未触发',
                },
                {
                  label: `对话轮次（${inspection.activeTurns} 轮）`,
                  tokens: inspection.turnsTokens,
                  tag:
                    inspection.maskedToolOutputs > 0
                      ? `已掩码 ${inspection.maskedToolOutputs} 处输出`
                      : '原文保留',
                },
              ];

              return (
                <>
                  <Box gap={2} alignItems="center">
                    <Box width={barWidth}>
                      <ProgressBar value={pct} />
                    </Box>
                    <Text color={THEME.text} bold>
                      {pct}%
                    </Text>
                    <Text color={THEME.textMuted}>
                      {formatTokens(inspection.totalEstimatedTokens)} / {formatTokens(budget)} tokens
                    </Text>
                    {contextWindowSourceLabel ? (
                      <Badge color="cyan">{contextWindowSourceLabel}</Badge>
                    ) : null}
                  </Box>
                  <Box gap={2} marginBottom={1}>
                    <Text color={THEME.textDim}>
                      低水位 {Math.round(inspection.lowWaterMarkRatio * 100)}%（压缩目标）
                    </Text>
                    <Text color={THEME.textDim}>
                      高水位 {Math.round(inspection.highWaterMarkRatio * 100)}%（触发阈值）
                    </Text>
                    <Text color={THEME.textDim}>
                      提示词 v{inspection.promptVersion} · 基前缀 #{inspection.staticPrefixHash.slice(0, 8)} · 轮次前缀 #{inspection.prefixHash.slice(0, 8)}
                    </Text>
                    {inspection.budgetConstrained ? (
                      <Badge color="yellow">预算偏紧</Badge>
                    ) : null}
                    {cacheHitPct !== undefined && cacheHitPct > 0 ? (
                      <Badge color="cyan">缓存 {cacheHitPct}%</Badge>
                    ) : null}
                  </Box>
                  {cacheTotals && cacheTotals.calls > 0 ? (
                    <Box gap={2} marginBottom={1}>
                      <Text color={THEME.sky}>
                        累计缓存 {calcCacheHitPct(cacheTotals) ?? 0}%
                      </Text>
                      <Text color={THEME.textDim}>
                        命中 {formatTokens(cacheTotals.cachedTokens)} / {formatTokens(cacheTotals.promptTokens)} tok
                        · 未命中 {formatTokens(cacheMissTokens(cacheTotals))} tok
                        · {cacheTotals.calls} 次 LLM 调用
                      </Text>
                    </Box>
                  ) : null}

                  {layers.map((layer) => {
                    const sharePct = Math.min(100, Math.round((layer.tokens / budget) * 100));
                    return (
                      <Box key={layer.label} gap={2} alignItems="center">
                        <Box width={24}>
                          <Text color={THEME.textMuted}>{layer.label}</Text>
                        </Box>
                        <Box width={14}>
                          <ProgressBar value={sharePct} />
                        </Box>
                        <Box width={10}>
                          <Text color={THEME.text}>{formatTokens(layer.tokens)} tok</Text>
                        </Box>
                        <Text color={THEME.textDim}>{layer.tag}</Text>
                      </Box>
                    );
                  })}

                  {inspection.hasCompaction && inspection.compactionSummary ? (
                    <Box marginTop={1} borderStyle="round" borderColor={THEME.border} paddingX={1}>
                      <Text color={THEME.textDim}>
                        最新压缩摘要：{truncateText(inspection.compactionSummary, Math.max(40, columns - 26))}
                      </Text>
                    </Box>
                  ) : null}

                  <Box marginTop={1} justifyContent="space-between">
                    <Text color={THEME.textDim}>
                      记忆挂载：当前用户消息尾部（本轮命中 {lastRecalledMemories.length} 条）
                    </Text>
                    <ClickableBox paddingX={1} hoverBackgroundColor={THEME.border} onClick={onCompactNow}>
                      {(hovered) => (
                        <Text color={hovered ? THEME.accent : THEME.accentSoft} bold={hovered}>
                          点击或按 c 立即压缩
                        </Text>
                      )}
                    </ClickableBox>
                  </Box>
                </>
              );
            })()}
          </Box>
        ) : (
          <Text color={THEME.textDim}>正在读取上下文信息…</Text>
        )
      ) : null}

      {/* 页签 2：工具与调度 */}
      {activeTab === 'tools' ? (
        <Box flexDirection="column">
          <Box justifyContent="space-between" marginBottom={1}>
            <StatusMessage variant="success">注册表已冻结，按名称字典序排列</StatusMessage>
            <Text color={THEME.textDim}>↑↓ / 悬停查看</Text>
          </Box>
          {tools.map((tool, idx) => {
            const selected = idx === Math.min(toolIdx, Math.max(0, tools.length - 1));
            const stat = toolStats.get(tool.name);
            const isRead = tool.sideEffect === 'read';
            return (
              <ClickableBox
                key={tool.name}
                justifyContent="space-between"
                gap={2}
                paddingX={1}
                hoverBackgroundColor={THEME.border}
                onClick={() => setToolIdx(idx)}
              >
                {(hovered) => (
                  <>
                    <Box gap={1}>
                      <Text color={selected || hovered ? THEME.accent : THEME.textDim}>
                        {selected || hovered ? GLYPHS.cursor : ' '}
                      </Text>
                      <Box width={12}>
                        <Text
                          color={selected || hovered ? THEME.text : THEME.textMuted}
                          bold={selected || hovered}
                        >
                          {tool.name}
                        </Text>
                      </Box>
                      <Badge color={isRead ? 'cyan' : 'yellow'}>
                        {isRead ? '只读' : '写入'}
                      </Badge>
                      <Badge
                        color={
                          tool.idempotency === 'natural'
                            ? 'green'
                            : tool.idempotency === 'keyed'
                              ? 'cyan'
                              : 'yellow'
                        }
                      >
                        {tool.idempotency === 'natural'
                          ? '自然幂等'
                          : tool.idempotency === 'keyed'
                            ? '幂等键'
                            : '非幂等'}
                      </Badge>
                      <Text color={THEME.surfaceDim}>
                        超时 {Math.round(tool.timeoutMs / 1000)}s · 上限 {tool.maxOutputChars} 字
                      </Text>
                    </Box>
                    <Text color={THEME.textDim}>
                      调用 {stat?.calls ?? 0}
                      {stat && stat.failures > 0 ? `（自愈/异常 ${stat.failures}）` : ''}
                    </Text>
                  </>
                )}
              </ClickableBox>
            );
          })}
          {tools[Math.min(toolIdx, Math.max(0, tools.length - 1))] ? (
            <Box marginTop={1} borderStyle="round" borderColor={THEME.border} paddingX={1} flexDirection="column">
              {(() => {
                const activeTool = tools[Math.min(toolIdx, Math.max(0, tools.length - 1))]!;
                return (
                  <>
                    <Text color={THEME.accentSoft} bold>
                      参数字段：{activeTool.parameterKeys.join(', ') || '无'}
                    </Text>
                    <Text color={THEME.textDim}>{truncateText(activeTool.description, 110)}</Text>
                  </>
                );
              })()}
            </Box>
          ) : null}
        </Box>
      ) : null}

      {/* 页签 3：Trace 瀑布流 */}
      {activeTab === 'trace' ? (
        <Box flexDirection="column">
          {recentSpans.length === 0 ? (
            <Text color={THEME.textDim}>当前会话还没有新的执行链路记录。</Text>
          ) : (
            <>
              {recentSpans.map((span, idx) => {
                const selected = idx === Math.min(traceIdx, recentSpans.length - 1);
                const ms = spanDuration(span);
                const pct = ms > 0 ? Math.min(100, Math.round((ms / maxSpanMs) * 100)) : 0;
                return (
                  <ClickableBox
                    key={`${span.traceId}_${span.timestamp}_${idx}`}
                    gap={1}
                    alignItems="center"
                    paddingX={1}
                    hoverBackgroundColor={THEME.border}
                    onClick={() => {
                      if (idx === traceIdx) setTraceExpanded((prev) => !prev);
                      else {
                        setTraceIdx(idx);
                        setTraceExpanded(true);
                      }
                    }}
                  >
                    {(hovered) => (
                      <>
                        <Text color={selected || hovered ? THEME.accent : THEME.textDim}>
                          {selected || hovered ? GLYPHS.cursor : ' '}
                        </Text>
                        <Text color={THEME.textDim}>{formatTime(span.timestamp)}</Text>
                        <Box width={10}>
                          <Text color={spanColor(span.kind)} bold={selected || hovered}>
                            {spanLabel(span.kind)}
                          </Text>
                        </Box>
                        <Box width={12}>
                          <ProgressBar value={pct} />
                        </Box>
                        <Box width={8}>
                          <Text color={THEME.textDim}>{ms > 0 ? formatDuration(ms) : '-'}</Text>
                        </Box>
                        <Text color={selected || hovered ? THEME.text : THEME.textMuted}>
                          {spanNote(span)}
                        </Text>
                      </>
                    )}
                  </ClickableBox>
                );
              })}

              {traceExpanded && recentSpans[Math.min(traceIdx, recentSpans.length - 1)] ? (
                <Box marginTop={1} borderStyle="round" borderColor={THEME.border} paddingX={1}>
                  <Text color={THEME.textDim}>
                    {truncateText(
                      JSON.stringify(recentSpans[Math.min(traceIdx, recentSpans.length - 1)]),
                      280,
                    )}
                  </Text>
                </Box>
              ) : (
                <Box marginTop={1}>
                  <Text color={THEME.textDim}>↑↓ / 点击选择 · Enter 展开/收起详情</Text>
                </Box>
              )}
            </>
          )}
        </Box>
      ) : null}

      {/* 页签 4：真实记忆读出（SQLite FTS5 持久化） */}
      {activeTab === 'memory' ? (
        <Box flexDirection="column">
          <Box gap={1} marginBottom={0}>
            <Text color={THEME.accentSoft} bold>
              本轮真实召回
            </Text>
            <Text color={THEME.textDim}>
              （注入当前用户消息尾部 · 命中 {lastRecalledMemories.length} 条）
            </Text>
          </Box>
          {lastRecalledMemories.length === 0 ? (
            <Box marginLeft={2} marginBottom={1}>
              <Text color={THEME.textDim}>本轮未命中相关记忆</Text>
            </Box>
          ) : (
            <Box flexDirection="column" marginBottom={1}>
              {lastRecalledMemories.map((item) => {
                const badge = memorySourceBadge(item.source);
                return (
                  <Box key={item.id} marginLeft={2} gap={1}>
                    <Badge color={badge.color}>{badge.label}</Badge>
                    {item.score !== undefined ? (
                      <Text color={THEME.sky}>{item.score.toFixed(2)}</Text>
                    ) : null}
                    <Text color={THEME.text}>
                      {truncateText(item.content, Math.max(32, columns - 32))}
                    </Text>
                  </Box>
                );
              })}
            </Box>
          )}

          <Box justifyContent="space-between">
            <Box gap={1}>
              <Text color={THEME.accentSoft} bold>
                持久化记忆库
              </Text>
              <Text color={THEME.textDim}>（共 {storedMemories.length} 条 · FTS5 检索）</Text>
            </Box>
            <ClickableBox
              paddingX={1}
              hoverBackgroundColor={THEME.border}
              onClick={() => setAddingMemory(true)}
            >
              {(hovered) => (
                <Text color={hovered ? THEME.accent : THEME.textDim} bold={hovered}>
                  a 新增 · d 删除
                </Text>
              )}
            </ClickableBox>
          </Box>

          {storedMemories.length === 0 ? (
            <Box marginLeft={2} marginTop={0}>
              <Text color={THEME.textDim}>
                暂无记忆。对话中助手会按需调用 memory 工具沉淀，或按 a 手动添加。
              </Text>
            </Box>
          ) : (
            storedMemories.slice(0, 8).map((item, idx) => {
              const selected = idx === Math.min(memoryIdx, storedMemories.length - 1);
              const badge = memorySourceBadge(item.source);
              return (
                <ClickableBox
                  key={item.id}
                  justifyContent="space-between"
                  gap={2}
                  paddingX={1}
                  hoverBackgroundColor={THEME.border}
                  onClick={() => setMemoryIdx(idx)}
                >
                  {(hovered) => (
                    <>
                      <Box gap={1} flexShrink={1}>
                        <Text color={selected || hovered ? THEME.accent : THEME.textDim}>
                          {selected || hovered ? GLYPHS.cursor : ' '}
                        </Text>
                        <Badge color={badge.color}>{badge.label}</Badge>
                        <Text
                          color={selected || hovered ? THEME.text : THEME.textMuted}
                          bold={selected || hovered}
                          wrap="truncate-end"
                        >
                          {truncateText(item.content, Math.max(28, columns - 40))}
                        </Text>
                      </Box>
                      <Text color={THEME.textDim}>{formatRelativeAge(item.timestamp)}</Text>
                    </>
                  )}
                </ClickableBox>
              );
            })
          )}

          {addingMemory ? (
            <Box marginTop={1} borderStyle="round" borderColor={THEME.borderFocus} paddingX={1} gap={1}>
              <Text color={THEME.accent}>新增记忆 {GLYPHS.prompt}</Text>
              <TextInput
                placeholder="例如：回答尽量简洁，优先给可执行命令"
                onSubmit={(val) => {
                  const text = val.trim();
                  if (text) onAddMemory(text);
                  setAddingMemory(false);
                }}
              />
            </Box>
          ) : null}
        </Box>
      ) : null}
    </Box>
  );
}
