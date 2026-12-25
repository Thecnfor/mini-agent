import { Badge, Spinner } from '@inkjs/ui';
import { Box, Text } from 'ink';
import { memo, useEffect, useMemo, useState } from 'react';
import { formatToolCallSummary } from '../formatters.js';
import { renderStreamingTailToAnsi } from '../markdown.js';
import { formatDuration, GLYPHS, LOOP_STAGE_LABELS, THEME, truncateText } from '../theme.js';
import type { LoopStage, ToolRecord } from '../types.js';
import { ToolRow } from './MessageItem.js';

export interface LiveTurnViewProps {
  active: boolean;
  turnStartMs: number;
  step: number;
  maxSteps: number;
  stage: LoopStage;
  thinkingText: string;
  tools: readonly ToolRecord[];
  contentText: string;
  showThinking: boolean;
  columns: number;
  rows: number;
}

const STAGE_ORDER: Record<LoopStage, number> = {
  input: 0,
  decide: 1,
  tools: 2,
  converge: 3,
};

function LoopStageRail({
  stage,
  step,
  maxSteps,
  runningToolCount,
  hasWriteTool,
}: {
  stage: LoopStage;
  step: number;
  maxSteps: number;
  runningToolCount: number;
  hasWriteTool: boolean;
}) {
  const currentIdx = STAGE_ORDER[stage];

  return (
    <Box gap={1} marginLeft={2}>
      {LOOP_STAGE_LABELS.map((item, idx) => {
        const done = idx < currentIdx;
        const active = idx === currentIdx;
        const icon = done ? GLYPHS.ok : active ? GLYPHS.dotOn : GLYPHS.dotOff;
        const color = done ? THEME.sage : active ? THEME.accent : THEME.surfaceDim;
        return (
          <Box key={item.id} gap={0}>
            <Text color={color} bold={active}>
              {icon} {item.label}
            </Text>
            {idx < LOOP_STAGE_LABELS.length - 1 ? <Text color={THEME.surfaceDim}> ──</Text> : null}
          </Box>
        );
      })}
      <Text color={THEME.textDim}>
        第 {Math.max(1, step)}/{maxSteps} 步
      </Text>
      {stage === 'tools' && runningToolCount > 0 ? (
        <Badge color={hasWriteTool ? 'yellow' : 'cyan'}>
          {hasWriteTool ? '写入串行' : runningToolCount > 1 ? '只读并发' : '只读执行'}
        </Badge>
      ) : null}
    </Box>
  );
}

export const LiveTurnView = memo(function LiveTurnView({
  active,
  turnStartMs,
  step,
  maxSteps,
  stage,
  thinkingText,
  tools,
  contentText,
  showThinking,
  columns,
  rows,
}: LiveTurnViewProps) {
  const [elapsedMs, setElapsedMs] = useState(0);

  useEffect(() => {
    if (!active) {
      setElapsedMs(0);
      return;
    }
    setElapsedMs(Math.max(0, Date.now() - turnStartMs));
    const timer = setInterval(() => {
      setElapsedMs(Math.max(0, Date.now() - turnStartMs));
    }, 1000);
    return () => clearInterval(timer);
  }, [active, turnStartMs]);

  const contentWidth = Math.max(40, columns - 4);
  const thinkingLines = useMemo(
    () => (thinkingText.trim().length > 0 ? thinkingText.trim().split('\n') : []),
    [thinkingText],
  );
  const visibleThinking = showThinking ? thinkingLines.slice(-4) : thinkingLines.slice(-2);
  const hiddenThinkingCount = Math.max(0, thinkingLines.length - visibleThinking.length);

  const runningTools = useMemo(() => tools.filter((t) => t.status === 'running'), [tools]);
  const completedTools = useMemo(() => tools.filter((t) => t.status !== 'running'), [tools]);
  const visibleCompletedTools = completedTools.slice(-3);
  const hiddenCompletedCount = Math.max(0, completedTools.length - visibleCompletedTools.length);
  const hasWriteTool = runningTools.some((t) => t.toolName === 'todo');

  // Keep total dynamic frame strictly below terminal height so Ink never triggers full-clear scrollback wipes.
  const stageRows = columns >= 88 ? 1 : 0;
  const thinkingRows = visibleThinking.length > 0 ? 1 + visibleThinking.length : 0;
  const toolRows =
    (hiddenCompletedCount > 0 ? 1 : 0) +
    visibleCompletedTools.length * 2 +
    runningTools.length;
  const chromeRows = 12; // composer + status + footer + margins + hidden-line notice
  const maxContentLines = Math.max(4, rows - (stageRows + thinkingRows + toolRows + chromeRows));

  const tail = useMemo(
    () =>
      active && contentText.trim().length > 0
        ? renderStreamingTailToAnsi(contentText, contentWidth, maxContentLines)
        : { text: '', hiddenLines: 0 },
    [active, contentText, contentWidth, maxContentLines],
  );

  if (!active) return null;

  const hasContent = tail.text.length > 0;

  return (
    <Box flexDirection="column" marginTop={1} marginBottom={1}>
      {columns >= 88 ? (
        <LoopStageRail
          stage={stage}
          step={step}
          maxSteps={maxSteps}
          runningToolCount={runningTools.length}
          hasWriteTool={hasWriteTool}
        />
      ) : null}

      {thinkingLines.length > 0 ? (
        <Box flexDirection="column" marginLeft={2}>
          <Text color={THEME.textDim}>
            {GLYPHS.thought} 正在思考
            {hiddenThinkingCount > 0 ? `（另有 ${hiddenThinkingCount} 行）` : ''}
          </Text>
          {visibleThinking.map((line, idx) => (
            <Text key={idx} color={THEME.textDim} italic wrap="truncate-end">
              {GLYPHS.rail} {truncateText(line, Math.max(36, columns - 8))}
            </Text>
          ))}
        </Box>
      ) : null}

      {hiddenCompletedCount > 0 ? (
        <Box marginLeft={2}>
          <Text color={THEME.textDim}>… 更早完成 {hiddenCompletedCount} 项工具调用</Text>
        </Box>
      ) : null}

      {visibleCompletedTools.map((tool) => (
        <ToolRow key={tool.id} tool={tool} />
      ))}

      {runningTools.map((tool) => {
        const summary = formatToolCallSummary(tool.toolName, tool.rawArguments, 'running');
        return (
          <Box key={tool.id} marginLeft={2} gap={1}>
            <Spinner label={summary.headline} />
          </Box>
        );
      })}

      {hasContent ? (
        <Box flexDirection="column" marginTop={1}>
          {tail.hiddenLines > 0 ? (
            <Box marginLeft={2}>
              <Text color={THEME.textDim}>
                ↑ 上方 {tail.hiddenLines} 行已收起（完成后完整进入原生滚动区）
              </Text>
            </Box>
          ) : null}
          <Box gap={1} alignItems="flex-start">
            <Text color={THEME.accent}>{GLYPHS.brand}</Text>
            <Box flexDirection="column" flexGrow={1}>
              <Text>
                {tail.text}
                <Text color={THEME.accent}>{GLYPHS.caret}</Text>
              </Text>
            </Box>
          </Box>
        </Box>
      ) : null}

      <Box marginLeft={2} justifyContent="space-between">
        <Spinner
          label={`${
            runningTools.length > 0
              ? '等待工具返回'
              : hasContent
                ? '正在生成回复'
                : '思考中'
          } · ${formatDuration(elapsedMs)}`}
        />
        <Text color={THEME.textDim}>输入消息可在当前步后立即引导 · Esc 中断</Text>
      </Box>
    </Box>
  );
});
