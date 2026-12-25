import { useCallback } from 'react';
import type { SlashCommandDef } from '../commands.js';
import type { ActiveOverlay, HistoryEntry, InspectorTab } from '../types.js';
import { makeEntryId, makeNextWindowId } from './useAgentController.js';

export interface UseSlashCommandsOptions {
  hasBundle: boolean;
  openTabs: readonly string[];
  sessionIds: readonly string[];
  sessionId: string;
  setInputValue: (val: string) => void;
  exit: () => void;
  openOverlay: (next: ActiveOverlay) => void;
  openInspectorAt: (tab: InspectorTab) => Promise<void>;
  openSessionHub: () => void;
  showTodosInline: () => Promise<void>;
  switchSession: (id: string, opts?: { notice?: string }) => Promise<void>;
  compactCurrentSession: () => Promise<void>;
  clearCurrentHistory: () => void;
  appendSessionEntries: (sid: string, ...entries: HistoryEntry[]) => void;
}

export function useSlashCommands(opts: UseSlashCommandsOptions) {
  const executeSlashCommand = useCallback(
    async (raw: string) => {
      const trimmed = raw.trim();
      const [cmdRaw = '', ...restParts] = trimmed.split(/\s+/);
      const cmd = cmdRaw.toLowerCase();
      const arg = restParts.join(' ').trim();
      opts.setInputValue('');

      if (cmd === '/exit' || cmd === '/quit') {
        opts.exit();
        return;
      }
      if (cmd === '/help') {
        opts.openOverlay('help');
        return;
      }
      if (cmd === '/config') {
        opts.openOverlay('config');
        return;
      }
      if (cmd === '/model') {
        opts.openOverlay('model');
        return;
      }
      if (!opts.hasBundle) {
        opts.openOverlay('config');
        return;
      }
      if (cmd === '/clear') {
        opts.clearCurrentHistory();
        return;
      }
      if (cmd === '/inspect' || cmd === '/context') {
        await opts.openInspectorAt('context');
        return;
      }
      if (cmd === '/tools') {
        await opts.openInspectorAt('tools');
        return;
      }
      if (cmd === '/trace') {
        await opts.openInspectorAt('trace');
        return;
      }
      if (cmd === '/memory') {
        await opts.openInspectorAt('memory');
        return;
      }
      if (cmd === '/todos') {
        await opts.showTodosInline();
        return;
      }
      if (cmd === '/sessions') {
        opts.openSessionHub();
        return;
      }
      if (cmd === '/session') {
        if (!arg) {
          opts.openSessionHub();
          return;
        }
        await opts.switchSession(arg, { notice: `已切换到「${arg}」窗口` });
        return;
      }
      if (cmd === '/new') {
        const nextId = makeNextWindowId([...opts.openTabs, ...opts.sessionIds]);
        await opts.switchSession(nextId);
        return;
      }
      if (cmd === '/compact') {
        await opts.compactCurrentSession();
        return;
      }

      opts.appendSessionEntries(opts.sessionId, {
        id: makeEntryId('notice'),
        kind: 'notice',
        tone: 'warning',
        text: `未找到命令 ${cmd}，输入 /help 查看全部命令。`,
      });
    },
    [opts],
  );

  const pickSlashCommand = useCallback(
    (cmd: SlashCommandDef) => {
      if (cmd.name === '/session') {
        opts.setInputValue('/session ');
      } else {
        void executeSlashCommand(cmd.name);
      }
    },
    [executeSlashCommand, opts],
  );

  return { executeSlashCommand, pickSlashCommand };
}
