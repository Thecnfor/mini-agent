import { Box, Text } from 'ink';
import type { SlashCommandDef } from '../commands.js';
import { GLYPHS, THEME } from '../theme.js';
import { ClickableBox } from './ClickableBox.js';

export interface SlashPaletteProps {
  commands: readonly SlashCommandDef[];
  selectedIndex: number;
  onSelectCommand?: (command: SlashCommandDef) => void;
}

export function SlashPalette({ commands, selectedIndex, onSelectCommand }: SlashPaletteProps) {
  if (commands.length === 0) return null;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={THEME.border}
      paddingX={1}
      marginBottom={0}
    >
      {commands.map((cmd, idx) => {
        const selected = idx === selectedIndex;
        return (
          <ClickableBox
            key={cmd.name}
            gap={2}
            onClick={onSelectCommand ? () => onSelectCommand(cmd) : undefined}
          >
            {(hovered) => (
              <>
                <Box width={18}>
                  <Text
                    color={selected || hovered ? THEME.accent : THEME.textMuted}
                    bold={selected || hovered}
                  >
                    {selected || hovered ? `${GLYPHS.cursor} ` : '  '}
                    {cmd.usage}
                  </Text>
                </Box>
                <Text color={selected || hovered ? THEME.text : THEME.textDim}>
                  {cmd.description}
                </Text>
              </>
            )}
          </ClickableBox>
        );
      })}
      <Box paddingLeft={2}>
        <Text color={THEME.textDim}>继续输入筛选 · ↑↓ 选择 · Tab 补全 · Enter 执行</Text>
      </Box>
    </Box>
  );
}
