import { useMouse } from '@ink-tools/ink-mouse';
import { Box, Static, useApp, useInput, useWindowSize } from 'ink';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { filterSlashCommands } from './commands.js';
import { Composer } from './components/Composer.js';
import { EmptyState } from './components/EmptyState.js';
import { InspectorDeck } from './components/InspectorDeck.js';
import { LiveTurnView } from './components/LiveTurnView.js';
import { MessageItem } from './components/MessageItem.js';
import { ModelPickerOverlay } from './components/ModelPickerOverlay.js';
import { HelpOverlay } from './components/Overlays.js';
import { SessionHub } from './components/SessionHub.js';
import { SetupWizard } from './components/SetupWizard.js';
import { SlashPalette } from './components/SlashPalette.js';
import { StatusHud } from './components/StatusHud.js';
import type { CliRuntimeConfig, ConfigProfile } from './config.js';
import { STARTER_PROMPTS } from './formatters.js';
import { makeNextWindowId, useAgentController } from './hooks/useAgentController.js';
import { useSlashCommands } from './hooks/useSlashCommands.js';
import { getEncryptedConfigPath } from './secret-store.js';
import type { ActiveOverlay, InspectorTab } from './types.js';

export interface AppProps {
  initialConfig: CliRuntimeConfig;
  initialProfiles: readonly ConfigProfile[];
  initialActiveProfileId: string;
  initialSessionId: string;
  initialConfigError?: string;
  onClearScreen?: () => void;
}

const DISABLE_MOUSE_SEQ = '\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l';

/**
 * Enables terminal mouse tracking ONLY while an interactive overlay/TUI is open,
 * so normal chat preserves 100% native scrolling and drag-select text copying.
 */
function MouseModeSync({ enabled }: { enabled: boolean }) {
  const mouse = useMouse();
  const mouseRef = useRef(mouse);
  mouseRef.current = mouse;

  useEffect(() => {
    if (enabled) {
      if (mouse.isTracking && !mouse.isEnabled) {
        mouse.enable();
      }
      return;
    }
    if (mouse.isEnabled) {
      mouse.disable();
    }
    if (process.stdout.isTTY) {
      process.stdout.write(DISABLE_MOUSE_SEQ);
    }
  }, [enabled, mouse.isTracking, mouse.isEnabled, mouse.enable, mouse.disable]);

  useEffect(() => {
    return () => {
      mouseRef.current.disable();
      if (process.stdout.isTTY) {
        process.stdout.write(DISABLE_MOUSE_SEQ);
      }
    };
  }, []);

  return null;
}

export function App({
  initialConfig,
  initialProfiles,
  initialActiveProfileId,
  initialSessionId,
  initialConfigError,
  onClearScreen,
}: AppProps) {
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();

  const [overlay, setOverlay] = useState<ActiveOverlay>(
    initialConfig.apiKey.trim().length > 0 ? 'none' : 'config',
  );
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('context');
  const [showThinking, setShowThinking] = useState(false);
  const [staticKey, setStaticKey] = useState(0);
  const [inputValue, setInputValue] = useState('');
  const [slashIdx, setSlashIdx] = useState(0);
  const [exitArmed, setExitArmed] = useState(false);
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearView = useCallback(() => onClearScreen?.(), [onClearScreen]);
  const bumpStaticKey = useCallback(() => setStaticKey((k) => k + 1), []);
  const openOverlay = useCallback(
    (next: ActiveOverlay) => {
      clearView();
      setOverlay(next);
    },
    [clearView],
  );
  const closeOverlay = useCallback(() => {
    clearView();
    setOverlay('none');
    bumpStaticKey();
  }, [bumpStaticKey, clearView]);

  const controller = useAgentController({
    initialConfig,
    initialProfiles,
    initialActiveProfileId,
    initialSessionId,
    initialConfigError,
    clearView,
    openOverlay,
    setOverlay,
    setInspectorTab,
    bumpStaticKey,
  });

  const { executeSlashCommand, pickSlashCommand } = useSlashCommands({
    hasBundle: Boolean(controller.bundle),
    openTabs: controller.openTabs,
    sessionIds: controller.sessionsList.map((s) => s.sessionId),
    sessionId: controller.sessionId,
    setInputValue,
    exit,
    openOverlay,
    openInspectorAt: controller.openInspectorAt,
    openSessionHub: controller.openSessionHub,
    showTodosInline: controller.showTodosInline,
    switchSession: controller.switchSession,
    compactCurrentSession: controller.compactCurrentSession,
    clearCurrentHistory: controller.clearCurrentHistory,
    appendSessionEntries: controller.appendSessionEntries,
  });

  const isBusy = controller.activeLive.isBusy;

  const slashActive =
    overlay === 'none' &&
    inputValue.startsWith('/') &&
    !inputValue.includes('\n') &&
    !inputValue.includes(' ');
  const matchedCommands = useMemo(
    () => (slashActive ? filterSlashCommands(inputValue) : []),
    [slashActive, inputValue],
  );
  const showSlashPalette = slashActive && matchedCommands.length > 0;

  useEffect(() => {
    setSlashIdx((prev) => {
      if (matchedCommands.length === 0) return 0;
      return Math.min(prev, matchedCommands.length - 1);
    });
  }, [matchedCommands.length]);

  const handleComposerSubmit = useCallback(
    (value: string) => {
      const trimmed = value.trim();
      if (!trimmed) return;

      if (showSlashPalette && !trimmed.includes(' ')) {
        const picked = matchedCommands[slashIdx] ?? matchedCommands[0];
        if (picked) {
          pickSlashCommand(picked);
          return;
        }
      }

      if (trimmed.startsWith('/')) {
        void executeSlashCommand(trimmed);
        return;
      }

      controller.queueOrRunPrompt(trimmed);
    },
    [controller, executeSlashCommand, matchedCommands, pickSlashCommand, showSlashPalette, slashIdx],
  );

  useInput((input, key) => {
    if (key.ctrl && input === 'c') {
      if (isBusy) {
        controller.abortActiveSession('Aborted by Ctrl+C');
        return;
      }
      if (overlay === 'none' && inputValue.length > 0) {
        setInputValue('');
        return;
      }
      if (exitArmed) {
        if (exitTimerRef.current) clearTimeout(exitTimerRef.current);
        exit();
        return;
      }
      setExitArmed(true);
      if (exitTimerRef.current) clearTimeout(exitTimerRef.current);
      exitTimerRef.current = setTimeout(() => setExitArmed(false), 2000);
      return;
    }

    if (overlay === 'config' || overlay === 'model' || overlay === 'sessions' || overlay === 'inspector') {
      return;
    }

    if (key.escape) {
      if (overlay !== 'none') {
        closeOverlay();
        return;
      }
      if (isBusy) {
        controller.abortActiveSession('Aborted by Esc');
        return;
      }
      if (inputValue.length > 0) {
        setInputValue('');
      }
      return;
    }

    if (overlay === 'help') {
      if (key.return || input === 'q') closeOverlay();
      return;
    }

    if (key.ctrl && input === 'o') {
      void controller.openInspectorAt('context');
      return;
    }
    if (key.ctrl && input === 's') {
      controller.openSessionHub();
      return;
    }
    if (key.ctrl && input === 'l') {
      void controller.showTodosInline();
      return;
    }
    if (key.ctrl && input === 't') {
      setShowThinking((prev) => !prev);
      return;
    }

    if (showSlashPalette) {
      if (key.upArrow) {
        setSlashIdx((prev) => (prev - 1 + matchedCommands.length) % matchedCommands.length);
        return;
      }
      if (key.downArrow) {
        setSlashIdx((prev) => (prev + 1) % matchedCommands.length);
        return;
      }
      if (key.tab) {
        const picked = matchedCommands[slashIdx] ?? matchedCommands[0];
        if (picked) {
          setInputValue(picked.name === '/session' ? '/session ' : picked.name);
        }
        return;
      }
    }

    if (inputValue.length === 0 && controller.bundle) {
      if (key.leftArrow && !key.meta) {
        controller.openSessionHub();
        return;
      }
      if (key.tab && controller.openTabs.length > 1) {
        const idx = controller.openTabs.indexOf(controller.sessionId);
        const nextIdx = key.shift
          ? (idx - 1 + controller.openTabs.length) % controller.openTabs.length
          : (idx + 1) % controller.openTabs.length;
        const target = controller.openTabs[nextIdx];
        if (target) void controller.switchSession(target);
        return;
      }
      if (key.meta && /^[1-9]$/.test(input)) {
        const target = controller.openTabs[Number(input) - 1];
        if (target) void controller.switchSession(target);
        return;
      }
      if (
        controller.activeHistory.length === 0 &&
        !isBusy &&
        (input === '1' || input === '2' || input === '3')
      ) {
        const starter = STARTER_PROMPTS.find((s) => s.key === input);
        if (starter) void controller.runUserPrompt(starter.prompt, controller.sessionId);
      }
    }
  });

  const anyOverlayOpen = overlay !== 'none';
  const showEmpty = controller.activeHistory.length === 0 && !isBusy && overlay === 'none';
  const openTodoCount = controller.todosList.filter((t) => t.status === 'open').length;
  const backgroundRunningCount = Object.entries(controller.liveBySession).filter(
    ([sid, state]) => sid !== controller.sessionId && state.isBusy,
  ).length;
  const backgroundUnreadCount = Object.entries(controller.liveBySession).filter(
    ([sid, state]) => sid !== controller.sessionId && state.unread,
  ).length;

  return (
    <Box flexDirection="column" width={columns}>
      <MouseModeSync enabled={anyOverlayOpen} />

      {overlay === 'sessions' ? (
        <SessionHub
          sessions={controller.sessionsList}
          openTabs={controller.openTabs}
          currentSessionId={controller.sessionId}
          liveBySession={controller.liveBySession}
          model={controller.config.model}
          searchBackend={controller.bundle?.searchBackend ?? 'Web Search'}
          contextWindowLabel={controller.contextWindow.label}
          cwd={process.cwd()}
          columns={columns}
          onOpenSession={(sid) => {
            closeOverlay();
            void controller.switchSession(sid);
          }}
          onStartNewTask={(prompt) => {
            const target = makeNextWindowId([
              ...controller.openTabs,
              ...controller.sessionsList.map((s) => s.sessionId),
            ]);
            closeOverlay();
            void controller.switchSession(target).then(() => {
              void controller.runUserPrompt(prompt, target);
            });
          }}
          onCreateBlank={() => {
            const target = makeNextWindowId([
              ...controller.openTabs,
              ...controller.sessionsList.map((s) => s.sessionId),
            ]);
            closeOverlay();
            void controller.switchSession(target);
          }}
          onRename={(oldId, newId) => {
            void controller.handleRenameSession(oldId, newId);
          }}
          onDelete={(targetId) => {
            void controller.handleDeleteSession(targetId);
          }}
          onReturn={closeOverlay}
        />
      ) : overlay === 'inspector' ? (
        <InspectorDeck
          activeTab={inspectorTab}
          onChangeTab={setInspectorTab}
          sessionId={controller.sessionId}
          contextWindowSourceLabel={controller.contextWindow.label}
          inspection={controller.inspection}
          cacheHitPct={controller.activeLive.lastCacheHitPct}
          tools={controller.toolDescriptors}
          spans={controller.traceSpans}
          lastRecalledMemories={controller.activeRecalled}
          storedMemories={controller.storedMemories}
          onCompactNow={() => {
            void controller.compactCurrentSession();
          }}
          onAddMemory={(content) => {
            void controller.addMemoryEntry(content);
          }}
          onDeleteMemory={(id) => {
            void controller.deleteMemoryEntry(id);
          }}
          onClose={closeOverlay}
          columns={columns}
        />
      ) : overlay === 'config' ? (
        <SetupWizard
          profiles={controller.profiles}
          activeProfileId={controller.activeProfileId}
          allowCancel={Boolean(controller.bundle)}
          configPath={getEncryptedConfigPath(controller.config.dataDir)}
          onSelectProfile={(id) => {
            void controller.handleSelectProfile(id);
          }}
          onCreateProfile={(res) => {
            void controller.handleCreateProfile(res);
          }}
          onDeleteProfile={(id) => {
            controller.handleDeleteProfile(id);
          }}
          onCancel={closeOverlay}
        />
      ) : overlay === 'model' ? (
        <ModelPickerOverlay
          currentModel={controller.config.model}
          apiKey={controller.config.apiKey}
          baseURL={controller.config.baseURL}
          onSelectModel={(model, ctxTokens) => {
            void controller.handleSelectModel(model, ctxTokens);
          }}
          onClose={closeOverlay}
        />
      ) : overlay === 'help' ? (
        <HelpOverlay onClose={closeOverlay} />
      ) : (
        <>
          <Static key={`${controller.sessionId}_${staticKey}`} items={controller.activeHistory}>
            {(entry) => (
              <MessageItem
                key={entry.id}
                entry={entry}
                showThinking={showThinking}
                columns={columns}
              />
            )}
          </Static>

          {showEmpty ? (
            <EmptyState
              sessionId={controller.sessionId}
              model={controller.config.model}
              contextWindowLabel={controller.contextWindow.label}
              searchBackend={controller.bundle?.searchBackend ?? 'Web Search'}
              onPickStarter={(prompt) => {
                void controller.runUserPrompt(prompt, controller.sessionId);
              }}
            />
          ) : null}

          {isBusy ? (
            <LiveTurnView
              active={isBusy}
              turnStartMs={controller.activeLive.turnStartMs}
              step={controller.activeLive.step}
              maxSteps={controller.activeLive.maxSteps}
              stage={controller.activeLive.stage}
              thinkingText={controller.activeLive.thinkingText}
              tools={controller.activeLive.tools}
              contentText={controller.activeLive.contentText}
              showThinking={showThinking}
              columns={columns}
              rows={rows}
            />
          ) : null}

          {showSlashPalette ? (
            <SlashPalette
              commands={matchedCommands}
              selectedIndex={slashIdx}
              onSelectCommand={pickSlashCommand}
            />
          ) : null}

          <Composer
            value={inputValue}
            onChange={setInputValue}
            onSubmit={handleComposerSubmit}
            onQuickStarter={(digit) => {
              const starter = STARTER_PROMPTS.find((s) => s.key === digit);
              if (starter) void controller.runUserPrompt(starter.prompt, controller.sessionId);
            }}
            onOpenSessionHub={controller.openSessionHub}
            history={controller.promptHistory}
            queuedPrompts={controller.activeQueue}
            isBusy={isBusy}
            isActive={!anyOverlayOpen}
            slashActive={showSlashPalette}
          />

          <StatusHud
            sessionId={controller.sessionId}
            backgroundRunningCount={backgroundRunningCount}
            backgroundUnreadCount={backgroundUnreadCount}
            estimatedTokens={controller.inspection?.totalEstimatedTokens ?? 0}
            contextBudgetTokens={controller.contextWindow.tokens}
            cacheHitPct={controller.activeLive.lastCacheHitPct}
            openTodoCount={openTodoCount}
            exitArmed={exitArmed}
            onOpenSessions={controller.openSessionHub}
            onOpenInspector={() => {
              void controller.openInspectorAt('context');
            }}
            onOpenModelPicker={() => openOverlay('model')}
            columns={columns}
          />
        </>
      )}
    </Box>
  );
}
