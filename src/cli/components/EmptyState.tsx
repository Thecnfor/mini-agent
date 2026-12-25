import { Box, Text } from 'ink';
import { STARTER_PROMPTS } from '../formatters.js';
import { GLYPHS, THEME } from '../theme.js';
import { ClickableBox } from './ClickableBox.js';

export interface EmptyStateProps {
  sessionId: string;
  model: string;
  contextWindowLabel: string;
  searchBackend: 'DeepSeek Search' | 'Web Search';
  onPickStarter?: (prompt: string) => void;
}

export function EmptyState({
  sessionId,
  model,
  contextWindowLabel,
  searchBackend,
  onPickStarter,
}: EmptyStateProps) {
  const searchNote =
    searchBackend === 'DeepSeek Search'
      ? '原生联网搜索'
      : '公开网页搜索';

  return (
    <Box flexDirection="column" paddingX={2} paddingY={1}>
      <Box gap={2} marginBottom={1}>
        <Box flexDirection="column">
          <Text color={THEME.accent} bold>
            {' ▄███▄ '}
          </Text>
          <Text color={THEME.accent} bold>
            {' ▀█▄█▀ '}
          </Text>
        </Box>
        <Box flexDirection="column">
          <Box gap={1}>
            <Text color={THEME.text} bold>
              mini-agent
            </Text>
            <Text color={THEME.textDim}>·</Text>
            <Text color={THEME.accentSoft}>{sessionId}</Text>
          </Box>
          <Text color={THEME.textMuted}>
            {model} · {contextWindowLabel} 上下文 · {searchNote}
          </Text>
        </Box>
      </Box>

      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={THEME.border}
        paddingX={2}
        paddingY={1}
      >
        <Text color={THEME.accentSoft} bold>
          快速开始（按 1 / 2 / 3 直接发送）
        </Text>
        <Box flexDirection="column">
          {STARTER_PROMPTS.map((item) => (
            <ClickableBox
              key={item.key}
              gap={1}
              onClick={onPickStarter ? () => onPickStarter(item.prompt) : undefined}
            >
              {(hovered) => (
                <>
                  <Text color={THEME.accent} bold>
                    [{item.key}]
                  </Text>
                  <Text color={hovered ? THEME.accentSoft : THEME.text} bold underline={hovered}>
                    {item.label}
                  </Text>
                  <Text color={THEME.textDim}>— {item.prompt}</Text>
                </>
              )}
            </ClickableBox>
          ))}
        </Box>
      </Box>

      <Box marginTop={1}>
        <Text color={THEME.textDim}>
          {GLYPHS.prompt} 空输入按 ← 进入会话总览 · Ctrl+O 打开四页仪表盘 · /model 切换模型
        </Text>
      </Box>
    </Box>
  );
}
