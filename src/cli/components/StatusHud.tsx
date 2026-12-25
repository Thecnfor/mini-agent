import { ProgressBar, Spinner } from '@inkjs/ui';
import { Box, Text } from 'ink';
import { memo } from 'react';
import { formatTokens, GLYPHS, THEME } from '../theme.js';
import { ClickableBox } from './ClickableBox.js';

export interface StatusHudProps {
  sessionId: string;
  backgroundRunningCount: number;
  backgroundUnreadCount: number;
  estimatedTokens: number;
  contextBudgetTokens: number;
  cacheHitPct?: number;
  openTodoCount: number;
  exitArmed: boolean;
  onOpenSessions?: () => void;
  onOpenInspector?: () => void;
  onOpenModelPicker?: () => void;
  columns?: number;
}

export const StatusHud = memo(function StatusHud({
  sessionId,
  backgroundRunningCount,
  backgroundUnreadCount,
  estimatedTokens,
  contextBudgetTokens,
  cacheHitPct,
  openTodoCount,
  exitArmed,
  onOpenSessions,
  onOpenInspector,
  onOpenModelPicker,
  columns = 100,
}: StatusHudProps) {
  const ratio = contextBudgetTokens > 0 ? estimatedTokens / contextBudgetTokens : 0;
  const pct = Math.min(100, Math.round(ratio * 100));
  const compact = columns < 104;

  return (
    <Box justifyContent="space-between" paddingX={1}>
      <Box flexShrink={0} gap={1}>
        <ClickableBox onClick={onOpenSessions}>
          <Text color={THEME.accent} bold wrap="truncate-end">
            {GLYPHS.dotOn} {sessionId}
          </Text>
        </ClickableBox>
        <Box width={compact ? 5 : 8}>
          <ProgressBar value={pct} />
        </Box>
        <Text color={THEME.textDim} wrap="truncate-end">
          {compact
            ? `${pct}%/${formatTokens(contextBudgetTokens)}`
            : `${formatTokens(estimatedTokens)}/${formatTokens(contextBudgetTokens)}`}
        </Text>
        {cacheHitPct !== undefined && cacheHitPct > 0 ? (
          <Text color={THEME.sky} wrap="truncate-end">
            · 缓存 {cacheHitPct}%
          </Text>
        ) : null}
        <ClickableBox onClick={onOpenInspector}>
          <Text color={openTodoCount > 0 ? THEME.accentSoft : THEME.textDim} wrap="truncate-end">
            · 待办 {openTodoCount}
          </Text>
        </ClickableBox>
        {backgroundRunningCount > 0 ? (
          <ClickableBox onClick={onOpenSessions} gap={0}>
            <Spinner />
            <Text color={THEME.warning}> {backgroundRunningCount} 后台</Text>
          </ClickableBox>
        ) : backgroundUnreadCount > 0 ? (
          <ClickableBox onClick={onOpenSessions}>
            <Text color={THEME.sky} wrap="truncate-end">
              {GLYPHS.unread} {backgroundUnreadCount} 未读
            </Text>
          </ClickableBox>
        ) : null}
      </Box>

      <Box flexShrink={0} gap={1}>
        {exitArmed ? (
          <Text color={THEME.warning} bold wrap="truncate-end">
            再按一次 Ctrl+C 退出
          </Text>
        ) : (
          <>
            <ClickableBox onClick={onOpenSessions}>
              <Text color={THEME.textDim}>← 会话</Text>
            </ClickableBox>
            <Text color={THEME.surfaceDim}>·</Text>
            <ClickableBox onClick={onOpenInspector}>
              <Text color={THEME.textDim}>{compact ? 'Ctrl+O' : 'Ctrl+O 仪表盘'}</Text>
            </ClickableBox>
            {!compact ? (
              <>
                <Text color={THEME.surfaceDim}>·</Text>
                <ClickableBox onClick={onOpenModelPicker}>
                  <Text color={THEME.textDim}>/model</Text>
                </ClickableBox>
                <Text color={THEME.surfaceDim}>·</Text>
                <Text color={THEME.textDim}>/help</Text>
              </>
            ) : null}
          </>
        )}
      </Box>
    </Box>
  );
});
