export interface SlashCommandDef {
  name: string;
  usage: string;
  description: string;
  aliases?: readonly string[];
}

export const SLASH_COMMANDS: readonly SlashCommandDef[] = [
  {
    name: '/inspect',
    usage: '/inspect',
    description: '打开四页运行仪表盘（Ctrl+O）',
  },
  {
    name: '/context',
    usage: '/context',
    description: '查看上下文水位与前缀缓存分层',
  },
  {
    name: '/tools',
    usage: '/tools',
    description: '查看冻结工具注册表与调度策略',
  },
  {
    name: '/trace',
    usage: '/trace',
    description: '查看执行链路耗时瀑布图',
  },
  {
    name: '/memory',
    usage: '/memory',
    description: '查看真实记忆召回与持久化记忆库',
  },
  {
    name: '/todos',
    usage: '/todos',
    description: '在对话流中查看当前窗口待办（Ctrl+L）',
  },
  {
    name: '/sessions',
    usage: '/sessions',
    description: '管理多窗口会话（切换 / 改名 / 删除）',
  },
  {
    name: '/session',
    usage: '/session <id>',
    description: '切换或新建指定名称的窗口',
  },
  {
    name: '/new',
    usage: '/new',
    description: '新建一个空白对话窗口',
  },
  {
    name: '/compact',
    usage: '/compact',
    description: '立即压缩当前窗口较早对话',
  },
  {
    name: '/model',
    usage: '/model',
    description: '自动探测并切换当前模型',
  },
  {
    name: '/config',
    usage: '/config',
    description: '切换或管理加密模型配置',
  },
  {
    name: '/clear',
    usage: '/clear',
    description: '清屏（保留窗口对话记录）',
  },
  {
    name: '/help',
    usage: '/help',
    description: '查看命令与快捷键',
  },
  {
    name: '/exit',
    usage: '/exit',
    description: '退出程序',
    aliases: ['/quit'],
  },
];

export function filterSlashCommands(input: string): SlashCommandDef[] {
  const trimmed = input.trimStart();
  if (!trimmed.startsWith('/')) return [];
  const token = (trimmed.split(/\s+/)[0] ?? '').toLowerCase();
  if (!token || token === '/') {
    return [...SLASH_COMMANDS];
  }
  return SLASH_COMMANDS.filter(
    (cmd) =>
      cmd.name.toLowerCase().startsWith(token) ||
      cmd.aliases?.some((alias) => alias.toLowerCase().startsWith(token)),
  );
}
