import { resolve } from 'node:path';
import { MouseProvider } from '@ink-tools/ink-mouse';
import { ThemeProvider } from '@inkjs/ui';
import { Command } from 'commander';
import { render, type Instance } from 'ink';
import { App } from './App.js';
import { loadDotEnvIfPresent, resolveInitialRuntimeConfig } from './config.js';
import { editorialInkTheme } from './theme.js';

async function main(): Promise<void> {
  // 通过 dotenv 只读回退（绝不写 .env）。
  loadDotEnvIfPresent(resolve(process.cwd(), '.env'));

  const program = new Command()
    .name('mini-agent')
    .usage('[选项]')
    .description('TypeScript Agent Harness 命令行工具，支持多窗口会话与智能上下文管理')
    .helpOption('-h, --help', '显示帮助信息')
    .option('-u, --user <id>', '用户标识', process.env.AGENT_USER_ID ?? 'user-a')
    .option('-s, --session <id>', '初始会话窗口 ID', 'window-1')
    .option('-b, --budget <tokens>', '可选上下文窗口上限（默认自动探测）')
    .option('-d, --data-dir <dir>', '本地持久化与加密配置目录', process.env.AGENT_DATA_DIR ?? './data')
    .configureHelp({
      formatHelp(cmd, helper) {
        const termWidth = helper.padWidth(cmd, helper);
        const formatItem = (term: string, description: string) =>
          description ? `  ${term.padEnd(termWidth + 2)}${description}` : `  ${term}`;
        const lines: string[] = [`用法：${helper.commandUsage(cmd)}`];
        const options = helper.visibleOptions(cmd).map((opt) =>
          formatItem(
            helper.optionTerm(opt),
            (helper.optionDescription(opt) ?? '').replace(/ \(default: ([^)]+)\)$/, '（默认 $1）'),
          ),
        );
        if (options.length > 0) lines.push('', '选项：', ...options);
        return lines.join('\n');
      },
    })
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

  const resolved = await resolveInitialRuntimeConfig({
    dataDir: opts.dataDir,
    userId: opts.user,
    contextBudgetOverride,
  });

  // 退出时确保关闭终端鼠标上报，保持 shell 干净。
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

void main();
