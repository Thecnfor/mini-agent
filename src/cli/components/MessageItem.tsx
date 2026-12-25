import { Badge, ProgressBar, StatusMessage } from '@inkjs/ui';
import { Box, Text } from 'ink';
import { memo, useMemo } from 'react';
import { formatToolCallSummary } from '../formatters.js';
import { renderMarkdownToAnsi } from '../markdown.js';
import { formatDuration, formatTime, formatTokens, GLYPHS, THEME, truncateText } from '../theme.js';
import type { HistoryEntry, ToolRecord } from '../types.js';

export const ToolRow = memo(function ToolRow({ tool }: { tool: ToolRecord }) {
  const isOk = tool.status === 'ok';
  const icon = isOk ? GLYPHS.ok : GLYPHS.fail;
  const iconColor = isOk ? THEME.sage : THEME.coral;
  const summary = formatToolCallSummary(
    tool.toolName,
    tool.rawArguments,
    tool.status,
    tool.preview,
    tool.errorCode,
  );

  return (
    <Box flexDirection="column" marginLeft={2}>
      <Box gap={1}>
        <Text color={iconColor}>{icon}</Text>
        <Text color={THEME.textMuted}>{summary.headline}</Text>
      </Box>
      {summary.detail ? (
        <Box marginLeft={2}>
          <Text color={THEME.textDim}>
            {GLYPHS.rail} {summary.detail}
          </Text>
        </Box>
      ) : null}
    </Box>
  );
});

export interface MessageItemProps {
  entry: HistoryEntry;
  showThinking: boolean;
  columns: number;
}

const AssistantMessageBlock = memo(function AssistantMessageBlock({
  content,
  width,
}: {
  content: string;
  width: number;
}) {
  const rendered = useMemo(() => renderMarkdownToAnsi(content, width), [content, width]);
  return (
    <Box flexDirection="column" marginTop={1} marginBottom={1}>
      <Box gap={1} alignItems="flex-start">
        <Text color={THEME.accent}>{GLYPHS.brand}</Text>
        <Box flexDirection="column" flexGrow={1}>
          <Text>{rendered}</Text>
        </Box>
      </Box>
    </Box>
  );
});

export const MessageItem = memo(function MessageItem({
  entry,
  showThinking,
  columns,
}: MessageItemProps) {
  if (entry.kind === 'user') {
    const timeLabel = formatTime(entry.timestamp);
    return (
      <Box flexDirection="column" marginTop={1}>
        <Box gap={1}>
          <Text color={THEME.accent}>{GLYPHS.userRail}</Text>
          <Box flexGrow={1}>
            <Text color={THEME.text} bold>
              {entry.content}
            </Text>
          </Box>
          {timeLabel ? <Text color={THEME.textDim}>{timeLabel}</Text> : null}
        </Box>
      </Box>
    );
  }

  if (entry.kind === 'steering') {
    return (
      <Box marginLeft={2} gap={1}>
        <Text color={THEME.accent} bold>
          ↪
        </Text>
        <Text color={THEME.accentSoft}>
          运行中注入引导：{entry.messages.join(' / ')}
        </Text>
      </Box>
    );
  }

  if (entry.kind === 'compaction') {
    const ratioAfter =
      entry.tokensBefore > 0
        ? Math.max(0, Math.min(100, Math.round((entry.tokensAfter / entry.tokensBefore) * 100)))
        : 0;
    const savedPct = Math.max(0, 100 - ratioAfter);
    const summaryLines = entry.summary
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 3);

    return (
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={THEME.warning}
        paddingX={2}
        paddingY={0}
        marginY={1}
        marginLeft={2}
      >
        <Box justifyContent="space-between" gap={2}>
          <Box gap={1}>
            <Text color={THEME.warning} bold>
              {GLYPHS.thought} 上下文已滞回压缩
            </Text>
            <Badge color={entry.strategy === 'llm' ? 'cyan' : 'yellow'}>
              {entry.strategy === 'llm' ? 'LLM 摘要' : '规则降级'}
            </Badge>
          </Box>
          <Text color={THEME.textDim}>
            归档 {entry.compactedCount} 条 · 保留 {entry.preservedTodos} 项待办
          </Text>
        </Box>
        <Box gap={2} alignItems="center">
          <Box width={18}>
            <ProgressBar value={ratioAfter} />
          </Box>
          <Text color={THEME.textMuted}>
            {formatTokens(entry.tokensBefore)} → {formatTokens(entry.tokensAfter)} tokens（节省 {savedPct}%）
          </Text>
        </Box>
        {summaryLines.length > 0 ? (
          <Box flexDirection="column">
            {summaryLines.map((line, idx) => (
              <Text key={idx} color={THEME.textDim}>
                {GLYPHS.rail} {truncateText(line, Math.max(40, columns - 16))}
              </Text>
            ))}
          </Box>
        ) : null}
      </Box>
    );
  }

  if (entry.kind === 'thinking') {
    const durationPart = entry.durationMs !== undefined ? ` ${formatDuration(entry.durationMs)}` : '';
    if (!showThinking) {
      return (
        <Box marginLeft={2}>
          <Text color={THEME.textDim}>
            {GLYPHS.thought} 已思考{durationPart}（Ctrl+T 查看）
          </Text>
        </Box>
      );
    }

    const lines = entry.text.trim().split('\n');
    return (
      <Box flexDirection="column" marginLeft={2}>
        <Text color={THEME.textDim}>
          {GLYPHS.thought} 思考过程{durationPart}（Ctrl+T 收起）
        </Text>
        {lines.map((line, idx) => (
          <Text key={idx} color={THEME.textDim} italic>
            {GLYPHS.rail} {line}
          </Text>
        ))}
      </Box>
    );
  }

  if (entry.kind === 'tool') {
    return <ToolRow tool={entry.tool} />;
  }

  if (entry.kind === 'assistant') {
    return <AssistantMessageBlock content={entry.content} width={Math.max(40, columns - 4)} />;
  }

  return (
    <Box marginLeft={2}>
      <StatusMessage variant={entry.tone}>{entry.text}</StatusMessage>
    </Box>
  );
});
