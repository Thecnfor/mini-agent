import { Box, Text, useInput } from 'ink';
import { SLASH_COMMANDS } from '../commands.js';
import { GLYPHS, THEME } from '../theme.js';
import { ClickableBox } from './ClickableBox.js';

export function HelpOverlay({ onClose }: { onClose: () => void }) {
  useInput((_input, key) => {
    if (key.escape || key.return) onClose();
  });

  const shortcuts: ReadonlyArray<[string, string]> = [
    ['←（空输入）', '进入全屏会话总览（悬停/点击）'],
    ['对话区滑动与复制', '正常对话关闭鼠标捕获，原生选中'],
    ['Enter（生成中）', '当前步骤完成后即时注入引导'],
    ['1 / 2 / 3（空窗口）', '直接发送示例场景'],
    ['Alt+1~9 / Tab（空输入）', '快速切换窗口'],
    ['Ctrl+O', '四页仪表盘（上下文/工具/链路/记忆）'],
    ['Ctrl+S', '打开会话总览（同 ←）'],
    ['Ctrl+L', '在对话流中查看当前窗口待办'],
    ['Ctrl+T', '展开 / 收起思考过程'],
    ['Esc', '中断当前窗口并撤回引导 / 返回'],
    ['Ctrl+C ×2', '退出程序'],
  ];

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={THEME.accent} paddingX={2} paddingY={1}>
      <Box justifyContent="space-between" marginBottom={1}>
        <Text color={THEME.accent} bold>
          {GLYPHS.brand} 命令与快捷键
        </Text>
        <ClickableBox paddingX={1} hoverBackgroundColor={THEME.border} onClick={onClose}>
          {(hovered) => (
            <Text color={hovered ? THEME.accent : THEME.textDim} bold={hovered}>
              Esc / Enter 关闭
            </Text>
          )}
        </ClickableBox>
      </Box>

      <Box gap={4}>
        <Box flexDirection="column" width={42}>
          <Text color={THEME.accentSoft} bold>
            斜杠命令
          </Text>
          {SLASH_COMMANDS.map((cmd) => (
            <Box key={cmd.name} gap={1}>
              <Box width={15}>
                <Text color={THEME.text}>{cmd.usage}</Text>
              </Box>
              <Text color={THEME.textDim}>{cmd.description}</Text>
            </Box>
          ))}
        </Box>

        <Box flexDirection="column">
          <Text color={THEME.accentSoft} bold>
            快捷键
          </Text>
          {shortcuts.map(([k, desc]) => (
            <Box key={k} gap={1}>
              <Box width={24}>
                <Text color={THEME.text}>{k}</Text>
              </Box>
              <Text color={THEME.textDim}>{desc}</Text>
            </Box>
          ))}
        </Box>
      </Box>
    </Box>
  );
}
