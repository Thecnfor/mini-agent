import { Badge, Spinner, StatusMessage, TextInput } from '@inkjs/ui';
import { Box, Text, useInput } from 'ink';
import { useState } from 'react';
import type { SessionSummaryInfo } from '../../session/types.js';
import { formatRelativeAge, GLYPHS, THEME, truncateText } from '../theme.js';
import type { SessionLiveState } from '../types.js';
import { ClickableBox } from './ClickableBox.js';

export interface SessionHubProps {
  sessions: readonly SessionSummaryInfo[];
  openTabs: readonly string[];
  currentSessionId: string;
  liveBySession: Readonly<Record<string, SessionLiveState>>;
  model: string;
  searchBackend: 'DeepSeek Search' | 'Web Search';
  contextWindowLabel: string;
  cwd: string;
  onOpenSession: (sessionId: string) => void;
  onStartNewTask: (prompt: string) => void;
  onCreateBlank: () => void;
  onRename: (oldId: string, newId: string) => void;
  onDelete: (sessionId: string) => void;
  onReturn: () => void;
  columns: number;
}

type HubSection = 'running' | 'needs_input' | 'completed';

interface HubRow {
  session: SessionSummaryInfo;
  section: HubSection;
  isCurrent: boolean;
  isBusy: boolean;
  isUnread: boolean;
}

export function SessionHub({
  sessions,
  openTabs,
  currentSessionId,
  liveBySession,
  model,
  searchBackend,
  contextWindowLabel,
  cwd,
  onOpenSession,
  onStartNewTask,
  onCreateBlank,
  onRename,
  onDelete,
  onReturn,
  columns,
}: SessionHubProps) {
  const byId = new Map<string, SessionSummaryInfo>();
  for (const s of sessions) byId.set(s.sessionId, s);
  for (const id of [...openTabs, currentSessionId]) {
    if (!byId.has(id)) {
      byId.set(id, {
        userId: '',
        sessionId: id,
        messageCount: 0,
        openTodoCount: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    }
  }

  const allRows: HubRow[] = Array.from(byId.values()).map((session) => {
    const live = liveBySession[session.sessionId];
    const isBusy = Boolean(live?.isBusy);
    const isUnread = session.sessionId !== currentSessionId && Boolean(live?.unread);
    const isCurrent = session.sessionId === currentSessionId;
    const section: HubSection = isBusy
      ? 'running'
      : isCurrent || session.messageCount === 0 || isUnread
        ? 'needs_input'
        : 'completed';
    return { session, section, isCurrent, isBusy, isUnread };
  });

  const runningRows = allRows.filter((r) => r.section === 'running');
  const needsInputRows = allRows.filter((r) => r.section === 'needs_input');
  const completedRows = allRows.filter((r) => r.section === 'completed');

  const [completedExpanded, setCompletedExpanded] = useState(true);
  const selectableRows = [
    ...runningRows,
    ...needsInputRows,
    ...(completedExpanded ? completedRows : []),
  ];

  const [selectedIdx, setSelectedIdx] = useState(() =>
    Math.max(0, selectableRows.findIndex((r) => r.isCurrent)),
  );
  const [focus, setFocus] = useState<'list' | 'newTask' | 'rename'>('list');
  const [renameInitial, setRenameInitial] = useState('');
  const [error, setError] = useState('');

  useInput((input, key) => {
    if (focus === 'rename') {
      if (key.escape) {
        setFocus('list');
        setError('');
      }
      return;
    }

    if (focus === 'newTask') {
      if (key.escape || key.tab) setFocus('list');
      return;
    }

    if (key.escape || key.rightArrow) {
      onReturn();
      return;
    }
    if (key.tab) {
      setFocus('newTask');
      return;
    }
    if (selectableRows.length > 0 && key.upArrow) {
      setSelectedIdx((prev) => (prev - 1 + selectableRows.length) % selectableRows.length);
      return;
    }
    if (selectableRows.length > 0 && key.downArrow) {
      setSelectedIdx((prev) => (prev + 1) % selectableRows.length);
      return;
    }
    if (input === 'n' || input === 'N') {
      onCreateBlank();
      return;
    }
    if (input === 'c' || input === 'C') {
      setCompletedExpanded((prev) => !prev);
      return;
    }

    const target = selectableRows[Math.min(selectedIdx, Math.max(0, selectableRows.length - 1))];
    if (!target) return;

    if (key.return) {
      onOpenSession(target.session.sessionId);
      return;
    }
    if (input === 'r' || input === 'R') {
      if (target.isBusy) {
        setError('后台正在运行的窗口暂不能改名');
        return;
      }
      setRenameInitial(target.session.sessionId);
      setError('');
      setFocus('rename');
      return;
    }
    if (input === 'x' || input === 'X' || input === 'd' || input === 'D') {
      if (target.isBusy) {
        setError('后台正在运行的窗口暂不能删除');
        return;
      }
      onDelete(target.session.sessionId);
      setSelectedIdx((prev) => Math.max(0, Math.min(prev, selectableRows.length - 2)));
    }
  });

  const previewWidth = Math.max(24, columns - 44);
  const clampedIdx = Math.min(selectedIdx, Math.max(0, selectableRows.length - 1));
  const selectedId = selectableRows[clampedIdx]?.session.sessionId;
  const searchNote = searchBackend === 'DeepSeek Search' ? '原生搜索' : '公开联网';

  const renderRow = (row: HubRow) => {
    const selected = focus === 'list' && row.session.sessionId === selectedId;
    const live = liveBySession[row.session.sessionId];
    const age = row.isBusy
      ? formatRelativeAge(new Date(live?.turnStartMs || Date.now()).toISOString())
      : formatRelativeAge(row.session.updatedAt);
    const fallbackPreview = row.isBusy
      ? live?.contentText.trim() || '正在思考或调用工具…'
      : row.session.messageCount === 0
        ? '发送消息开始对话'
        : `${row.session.messageCount} 条消息`;
    const preview = truncateText(row.session.lastMessagePreview || fallbackPreview, previewWidth);
    const nameLabel = row.isCurrent ? `current (${row.session.sessionId})` : row.session.sessionId;

    return (
      <ClickableBox
        key={row.session.sessionId}
        justifyContent="space-between"
        paddingX={1}
        gap={2}
        hoverBackgroundColor={THEME.border}
        onClick={() => onOpenSession(row.session.sessionId)}
      >
        {(hovered) => {
          const activeLook = selected || hovered;
          return (
            <>
              <Box gap={1} flexShrink={1}>
                {row.isBusy ? (
                  <Spinner />
                ) : row.isCurrent ? (
                  <Text color={THEME.warning} bold>
                    *
                  </Text>
                ) : row.isUnread ? (
                  <Text color={THEME.sky} bold>
                    {GLYPHS.unread}
                  </Text>
                ) : (
                  <Text color={activeLook ? THEME.accent : THEME.textDim}>
                    {activeLook ? GLYPHS.cursor : '·'}
                  </Text>
                )}
                <Box width={Math.min(26, Math.max(16, Math.floor(columns * 0.24)))}>
                  <Text
                    color={activeLook ? THEME.text : row.isCurrent ? THEME.accentSoft : THEME.textMuted}
                    bold={activeLook || row.isCurrent}
                    underline={hovered}
                    wrap="truncate-end"
                  >
                    {nameLabel}
                  </Text>
                </Box>
                <Text color={activeLook ? THEME.textMuted : THEME.textDim} wrap="truncate-end">
                  {preview}
                </Text>
              </Box>

              <Box gap={1} flexShrink={0}>
                {row.session.openTodoCount > 0 ? (
                  <Badge color="yellow">{`${row.session.openTodoCount} 待办`}</Badge>
                ) : null}
                {row.isUnread ? <Badge color="cyan">未读</Badge> : null}
                <Text color={THEME.textDim}>{age}</Text>
              </Box>
            </>
          );
        }}
      </ClickableBox>
    );
  };

  return (
    <Box flexDirection="column" paddingX={1} paddingY={1}>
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
            <Text color={THEME.textDim}>v0.1.0</Text>
          </Box>
          <Text color={THEME.textMuted}>
            {model} · {contextWindowLabel} 上下文 · {searchNote} · {truncateText(cwd, Math.max(24, columns - 58))}
          </Text>
          <Text color={THEME.textDim}>
            {runningRows.length > 0 ? `${runningRows.length} 运行中 · ` : ''}
            {needsInputRows.length} 待输入 · {completedRows.length} 已完成
          </Text>
        </Box>
      </Box>

      <Box marginBottom={1} gap={1}>
        <Text color={THEME.textDim}>当前会话已转入后台 · 点击或 Enter 打开 ·</Text>
        <ClickableBox hoverBackgroundColor={THEME.border} paddingX={1} onClick={onReturn}>
          {(hovered) => (
            <Text color={hovered ? THEME.accent : THEME.accentSoft} bold={hovered} underline={hovered}>
              Esc / → 返回
            </Text>
          )}
        </ClickableBox>
        <Text color={THEME.textDim}>·</Text>
        <ClickableBox hoverBackgroundColor={THEME.border} paddingX={1} onClick={onCreateBlank}>
          {(hovered) => (
            <Text color={hovered ? THEME.accent : THEME.accentSoft} bold={hovered} underline={hovered}>
              n 空白窗口
            </Text>
          )}
        </ClickableBox>
        <Text color={THEME.textDim}>· r 改名 · x 删除</Text>
      </Box>

      {runningRows.length > 0 ? (
        <Box flexDirection="column" marginBottom={1}>
          <Text color={THEME.accentSoft} bold>
            运行中
          </Text>
          {runningRows.map(renderRow)}
        </Box>
      ) : null}

      <Box flexDirection="column" marginBottom={1}>
        <Text color={THEME.sky} bold>
          待输入
        </Text>
        {needsInputRows.map(renderRow)}
      </Box>

      {completedRows.length > 0 ? (
        <Box flexDirection="column" marginBottom={1}>
          <ClickableBox
            hoverBackgroundColor={THEME.border}
            paddingX={1}
            onClick={() => setCompletedExpanded((prev) => !prev)}
          >
            {(hovered) => (
              <Text color={hovered ? THEME.accent : THEME.textDim} bold>
                {completedExpanded ? '▾' : '▸'} 已完成 ({completedRows.length})
              </Text>
            )}
          </ClickableBox>
          {completedExpanded ? completedRows.map(renderRow) : null}
        </Box>
      ) : null}

      {focus === 'rename' ? (
        <Box marginTop={1} borderStyle="round" borderColor={THEME.borderFocus} paddingX={1} gap={1}>
          <Text color={THEME.accent}>新窗口名 {GLYPHS.prompt}</Text>
          <TextInput
            defaultValue={renameInitial}
            onSubmit={(val) => {
              const nextName = val.trim();
              const target = selectableRows[clampedIdx];
              if (!target) return;
              if (!/^[a-zA-Z0-9._-]+$/.test(nextName)) {
                setError('窗口名仅支持字母、数字、点、下划线和短横线');
                return;
              }
              onRename(target.session.sessionId, nextName);
              setFocus('list');
              setError('');
            }}
          />
        </Box>
      ) : null}

      {error ? (
        <Box marginTop={1}>
          <StatusMessage variant="error">{error}</StatusMessage>
        </Box>
      ) : null}

      <Box flexDirection="column" marginTop={1}>
        <Text color={focus === 'newTask' ? THEME.accent : THEME.border}>
          {'─'.repeat(Math.max(40, columns - 4))}
        </Text>
        <ClickableBox
          gap={1}
          paddingX={1}
          hoverBackgroundColor={THEME.border}
          onClick={() => setFocus('newTask')}
        >
          {(hovered) => (
            <>
              <Text color={focus === 'newTask' || hovered ? THEME.accent : THEME.textDim} bold>
                {GLYPHS.prompt}
              </Text>
              <Box flexGrow={1}>
                <TextInput
                  isDisabled={focus !== 'newTask'}
                  placeholder="输入新任务直接开启新会话（点击或按 Tab 聚焦）…"
                  onSubmit={(val) => {
                    const prompt = val.trim();
                    if (!prompt) return;
                    onStartNewTask(prompt);
                  }}
                />
              </Box>
            </>
          )}
        </ClickableBox>
        <Text color={focus === 'newTask' ? THEME.accent : THEME.border}>
          {'─'.repeat(Math.max(40, columns - 4))}
        </Text>
        <Box paddingX={1}>
          <Text color={THEME.textDim}>
            Tab 切换列表/新建 · n 空白窗口 · c 折叠已完成 · Esc / → 返回对话 · Ctrl+C ×2 退出
          </Text>
        </Box>
      </Box>
    </Box>
  );
}
