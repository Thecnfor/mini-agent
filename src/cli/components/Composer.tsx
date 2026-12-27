import { TextInput } from '@inkjs/ui';
import { Box, Text, useInput } from 'ink';
import { useEffect, useRef, useState } from 'react';
import { GLYPHS, THEME, truncateText } from '../theme.js';

export interface ComposerProps {
  value: string;
  onChange: (next: string) => void;
  onSubmit: (value: string) => void;
  onQuickStarter?: (digit: '1' | '2' | '3') => void;
  onOpenSessionHub?: () => void;
  history: readonly string[];
  queuedPrompts?: readonly string[];
  isBusy?: boolean;
  isActive: boolean;
  slashActive?: boolean;
  placeholder?: string;
}

export function Composer({
  value,
  onChange,
  onSubmit,
  onQuickStarter,
  onOpenSessionHub,
  history,
  queuedPrompts = [],
  isBusy = false,
  isActive,
  slashActive = false,
  placeholder,
}: ComposerProps) {
  const [resetKey, setResetKey] = useState(0);
  const [defaultVal, setDefaultVal] = useState(value);
  const [historyIdx, setHistoryIdx] = useState<number | null>(null);
  const draftRef = useRef('');
  const internalValueRef = useRef(value);
  const swallowNextChangeRef = useRef(false);

  // 将程序化外部重置（提交、Esc 清空、Tab 补全）同步进非受控的 @inkjs/ui TextInput
  useEffect(() => {
    if (value !== internalValueRef.current) {
      internalValueRef.current = value;
      setDefaultVal(value);
      setResetKey((k) => k + 1);
    }
  }, [value]);

  useInput(
    (input, key) => {
      // 忽略全局 Ctrl/Alt 快捷键在 @inkjs/ui TextInput 内产生的字符回显
      if (
        (key.ctrl && (input === 'o' || input === 't' || input === 's' || input === 'l' || input === 'c')) ||
        (key.meta && /^[1-9]$/.test(input))
      ) {
        swallowNextChangeRef.current = true;
        setTimeout(() => {
          swallowNextChangeRef.current = false;
        }, 20);
        setDefaultVal(internalValueRef.current);
        setResetKey((k) => k + 1);
        return;
      }

      if (slashActive) return;

      // 空输入 + 左方向键打开会话总览 TUI（流式生成期间同样可用）
      if (!key.ctrl && !key.meta && internalValueRef.current.length === 0 && key.leftArrow && onOpenSessionHub) {
        onOpenSessionHub();
        return;
      }

      // 空窗口下 1 / 2 / 3 快捷示例触发键
      if (
        !isBusy &&
        !key.ctrl &&
        !key.meta &&
        internalValueRef.current.length === 0 &&
        onQuickStarter &&
        (input === '1' || input === '2' || input === '3')
      ) {
        onQuickStarter(input);
        return;
      }

      if (key.upArrow) {
        if (history.length === 0) return;
        let nextIdx: number;
        if (historyIdx === null) {
          draftRef.current = internalValueRef.current;
          nextIdx = history.length - 1;
        } else if (historyIdx > 0) {
          nextIdx = historyIdx - 1;
        } else {
          return;
        }
        const entry = history[nextIdx] ?? '';
        setHistoryIdx(nextIdx);
        internalValueRef.current = entry;
        setDefaultVal(entry);
        setResetKey((k) => k + 1);
        onChange(entry);
        return;
      }

      if (key.downArrow) {
        if (historyIdx === null) return;
        if (historyIdx < history.length - 1) {
          const nextIdx = historyIdx + 1;
          const entry = history[nextIdx] ?? '';
          setHistoryIdx(nextIdx);
          internalValueRef.current = entry;
          setDefaultVal(entry);
          setResetKey((k) => k + 1);
          onChange(entry);
        } else {
          const restored = draftRef.current;
          setHistoryIdx(null);
          internalValueRef.current = restored;
          setDefaultVal(restored);
          setResetKey((k) => k + 1);
          onChange(restored);
        }
      }
    },
    { isActive },
  );

  const effectivePlaceholder =
    placeholder ??
    (isBusy
      ? '回复中可直接输入补充或转向指令（当前步骤完成后立刻生效）…'
      : '说点什么，或输入 / 查看命令（空输入按 ← 切换会话）…');

  return (
    <Box flexDirection="column">
      {queuedPrompts.length > 0 ? (
        <Box marginLeft={2} gap={1}>
          <Text color={THEME.accent} bold>
            ↪
          </Text>
          <Text color={THEME.textDim}>
            引导待生效 ({queuedPrompts.length})：{truncateText(queuedPrompts[0] ?? '', 44)}
            （当前步骤完成后立刻注入 · Esc 撤回）
          </Text>
        </Box>
      ) : null}

      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={isBusy ? THEME.surfaceDim : THEME.borderFocus}
        paddingX={1}
      >
        <Box gap={1}>
          <Text color={isBusy ? THEME.textMuted : THEME.accent} bold>
            {GLYPHS.prompt}
          </Text>
          <Box flexGrow={1}>
            {/* 在 `/` 斜杠过滤与助手流式生成期间，始终保持 TextInput 处于激活状态 */}
            <TextInput
              key={resetKey}
              isDisabled={!isActive}
              defaultValue={defaultVal}
              placeholder={effectivePlaceholder}
              onChange={(next) => {
                if (swallowNextChangeRef.current) {
                  swallowNextChangeRef.current = false;
                  setResetKey((k) => k + 1);
                  return;
                }
                if (
                  !isBusy &&
                  internalValueRef.current.length === 0 &&
                  onQuickStarter &&
                  (next === '1' || next === '2' || next === '3')
                ) {
                  setResetKey((k) => k + 1);
                  return;
                }
                internalValueRef.current = next;
                setHistoryIdx(null);
                onChange(next);
              }}
              onSubmit={(submitted) => {
                const trimmed = submitted.trim();
                if (!trimmed) return;
                setHistoryIdx(null);
                draftRef.current = '';
                internalValueRef.current = '';
                setDefaultVal('');
                setResetKey((k) => k + 1);
                onChange('');
                onSubmit(submitted);
              }}
            />
          </Box>
        </Box>
      </Box>
    </Box>
  );
}
