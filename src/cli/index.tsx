import { resolve } from 'node:path';
import { MouseProvider } from '@ink-tools/ink-mouse';
import { ThemeProvider } from '@inkjs/ui';
import { Command } from 'commander';
import { render, type Instance } from 'ink';
import { App } from './App.js';
import { loadDotEnvIfPresent, resolveInitialRuntimeConfig } from './config.js';
import { editorialInkTheme } from './theme.js';

function main(): void {
  // Read-only fallback via dotenv (never writes .env).
  loadDotEnvIfPresent(resolve(process.cwd(), '.env'));

  const program = new Command()
    .name('mini-agent')
    .description('TypeScript Agent Harness CLI with Claude Code-style session hub and smart context sizing')
    .option('-u, --user <id>', 'User identifier', process.env.AGENT_USER_ID ?? 'user-a')
    .option('-s, --session <id>', 'Initial session window ID', 'window-1')
    .option('-b, --budget <tokens>', 'Optional context window override (defaults to auto-detect)')
    .option('-d, --data-dir <dir>', 'Local persistence & encrypted config directory', process.env.AGENT_DATA_DIR ?? './data')
    .parse(process.argv);

  const opts = program.opts<{
    user: string;
    session: string;
    budget?: string;
    dataDir: string;
  }>();

  const rawOverride = opts.budget ?? process.env.AGENT_CONTEXT_BUDGET;
  const parsedOverride = rawOverride && rawOverride.trim() ? Number(rawOverride.trim()) : undefined;
  const contextBudgetOverride =
    parsedOverride !== undefined && Number.isFinite(parsedOverride) && parsedOverride >= 1_024
      ? Math.round(parsedOverride)
      : undefined;

  const resolved = resolveInitialRuntimeConfig({
    dataDir: opts.dataDir,
    userId: opts.user,
    contextBudgetOverride,
  });

  // Ensure terminal mouse reporting is always disabled on exit so the shell stays clean.
  const disableMouseReporting = () => {
    if (process.stdout.isTTY) {
      process.stdout.write('\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l');
    }
  };
  process.once('exit', disableMouseReporting);

  let inkInstance: Instance | undefined;
  const clearScreen = () => {
    inkInstance?.clear();
    if (process.stdout.isTTY) {
      process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
    }
  };

  inkInstance = render(
    <MouseProvider autoEnable={false}>
      <ThemeProvider theme={editorialInkTheme}>
        <App
          initialConfig={resolved.config}
          initialProfiles={resolved.profiles}
          initialActiveProfileId={resolved.activeProfileId}
          initialSessionId={opts.session}
          initialConfigError={resolved.configError}
          onClearScreen={clearScreen}
        />
      </ThemeProvider>
    </MouseProvider>,
    { exitOnCtrlC: false, incrementalRendering: true, maxFps: 15 },
  );
}

main();
