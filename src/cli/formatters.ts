import { truncateText } from './theme.js';

export interface StarterPrompt {
  key: '1' | '2' | '3';
  label: string;
  hint: string;
  prompt: string;
}

export const STARTER_PROMPTS: readonly StarterPrompt[] = [
  {
    key: '1',
    label: '天气与带伞待办',
    hint: '天气 · 计算温差 · 写入待办',
    prompt: '查一下广州今天天气和温差，并记一条带伞待办',
  },
  {
    key: '2',
    label: '周报模板与待办',
    hint: '联网检索 · 写入当前窗口待办',
    prompt: '搜一下研发周报模板，并记一个周五提交周报的待办',
  },
  {
    key: '3',
    label: '精准数值计算',
    hint: '白名单 AST 计算',
    prompt: '帮我计算 (1280 - 340) * 1.13，并简要说明结果',
  },
];

function parseArgsObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

function stripEngineTags(text: string): string {
  return text
    .replace(/<\/?untrusted_tool_output[^>]*>/gi, '')
    .replace(/^\s*\[provider=[^\]]+\]\s*/i, '')
    .replace(/\[harness (?:warning|circuit breaker):[^\]]+\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function countSearchResults(preview: string): number {
  const matches = preview.match(/(?:^|\s)\d+\.\s+/g);
  return matches ? matches.length : 0;
}

function extractCalcResult(preview: string): string | undefined {
  const match = preview.match(/=\s*([^\s,，。;；]+)/);
  if (match?.[1]) return match[1];
  const trailing = preview.trim();
  return trailing && trailing.length <= 48 ? trailing : undefined;
}

export interface FormattedToolSummary {
  headline: string;
  detail?: string;
}

/**
 * Formats tool calls into concise human-readable Chinese lines
 * without leaking internal wrapper tags or raw JSON arguments.
 */
export function formatToolCallSummary(
  toolName: string,
  rawArguments: string,
  status: 'running' | 'ok' | 'error',
  preview?: string,
  errorCode?: string,
): FormattedToolSummary {
  const args = parseArgsObject(rawArguments) ?? {};
  const cleanedPreview = preview ? stripEngineTags(preview) : undefined;

  if (toolName === 'search') {
    const query = typeof args.query === 'string' ? truncateText(args.query, 28) : '';
    const subject = query ? `「${query}」` : '网页内容';
    if (status === 'running') {
      return { headline: `正在搜索${subject}` };
    }
    if (status === 'error') {
      return {
        headline: `搜索${subject}未成功`,
        detail: errorCode === 'TOOL_TIMEOUT' ? '网络响应超时，稍后可重试' : '网络暂时不可用',
      };
    }
    const count = cleanedPreview ? countSearchResults(cleanedPreview) : 0;
    const headline = count > 0 ? `搜索${subject} · 找到 ${count} 条结果` : `搜索${subject}`;
    const firstLine = cleanedPreview
      ? truncateText(cleanedPreview.replace(/^1\.\s+/, ''), 76)
      : undefined;
    return firstLine ? { headline, detail: firstLine } : { headline };
  }

  if (toolName === 'weather') {
    const city = typeof args.city === 'string' ? truncateText(args.city, 16) : '目标城市';
    const dayLabel = args.day === 'tomorrow' ? '明天' : '今天';
    if (status === 'running') {
      return { headline: `正在查询${city}${dayLabel}天气` };
    }
    if (status === 'error') {
      return {
        headline: `未查到「${city}」的天气`,
        detail: cleanedPreview?.includes('CITY_NOT_FOUND') ? '可以换个常见城市名试试' : '天气服务暂时不可用',
      };
    }
    return {
      headline: `查询${city}${dayLabel}天气`,
      ...(cleanedPreview ? { detail: truncateText(cleanedPreview, 80) } : {}),
    };
  }

  if (toolName === 'todo') {
    const action = typeof args.action === 'string' ? args.action : 'list';
    const title = typeof args.title === 'string' ? truncateText(args.title, 30) : '';
    const id = typeof args.id === 'string' ? args.id : '';
    if (action === 'add') {
      return {
        headline:
          status === 'running'
            ? `正在记下待办「${title}」`
            : status === 'error'
              ? `记下待办「${title}」未成功`
              : `记下待办「${title}」`,
      };
    }
    if (action === 'complete') {
      return {
        headline:
          status === 'running'
            ? `正在完成待办 ${id}`
            : status === 'error'
              ? `未找到待办 ${id}`
              : `已完成待办 ${id}`,
      };
    }
    if (action === 'remove') {
      return {
        headline:
          status === 'running'
            ? `正在删除待办 ${id}`
            : status === 'error'
              ? `删除待办 ${id} 未成功`
              : `已删除待办 ${id}`,
      };
    }
    return {
      headline: status === 'running' ? '正在查看待办清单' : '查看了当前窗口待办',
    };
  }

  if (toolName === 'memory') {
    const action = typeof args.action === 'string' ? args.action : 'search';
    const query = typeof args.query === 'string' ? truncateText(args.query, 24) : '';
    const content = typeof args.content === 'string' ? truncateText(args.content, 24) : '';
    const id = typeof args.id === 'string' ? args.id : '';
    if (action === 'save') {
      return {
        headline:
          status === 'running'
            ? `正在保存记忆「${content}」`
            : status === 'error'
              ? `保存记忆未成功`
              : `已保存记忆「${content}」`,
      };
    }
    if (action === 'remove') {
      return {
        headline:
          status === 'running'
            ? `正在删除记忆 ${id}`
            : status === 'error'
              ? `删除记忆 ${id} 未成功`
              : `已删除记忆 ${id}`,
      };
    }
    if (action === 'list') {
      return {
        headline: status === 'running' ? '正在查看长期记忆' : '查看了长期记忆',
      };
    }
    return {
      headline:
        status === 'running'
          ? `正在检索记忆「${query}」`
          : status === 'error'
            ? `检索记忆「${query}」未成功`
            : `检索记忆「${query}」`,
      ...(cleanedPreview && status === 'ok' ? { detail: truncateText(cleanedPreview, 76) } : {}),
    };
  }

  if (toolName === 'read_docs') {
    const action = typeof args.action === 'string' ? args.action : 'list';
    const path = typeof args.path === 'string' ? truncateText(args.path, 32) : '';
    const query = typeof args.query === 'string' ? truncateText(args.query, 24) : '';
    if (action === 'read') {
      return {
        headline:
          status === 'running'
            ? `正在读取文档 ${path}`
            : status === 'error'
              ? `读取文档 ${path} 被拒绝或失败`
              : `已读取文档 ${path}`,
      };
    }
    if (action === 'search') {
      return {
        headline:
          status === 'running'
            ? `正在文档中搜索「${query}」`
            : status === 'error'
              ? `文档搜索「${query}」失败`
              : `文档搜索「${query}」`,
        ...(cleanedPreview && status === 'ok' ? { detail: truncateText(cleanedPreview, 76) } : {}),
      };
    }
    return {
      headline: status === 'running' ? '正在列出可读文档' : '列出了项目文档',
    };
  }

  if (toolName === 'calculator') {
    const expr = typeof args.expression === 'string' ? truncateText(args.expression, 36) : '';
    if (status === 'running') {
      return { headline: expr ? `正在计算 ${expr}` : '正在计算' };
    }
    if (status === 'error') {
      return {
        headline: expr ? `无法计算 ${expr}` : '计算未成功',
        detail: '请检查表达式语法',
      };
    }
    const result = cleanedPreview ? extractCalcResult(cleanedPreview) : undefined;
    return {
      headline: expr && result ? `计算 ${expr} = ${result}` : expr ? `计算 ${expr}` : '完成计算',
    };
  }

  return {
    headline: status === 'running' ? `正在执行 ${toolName}` : status === 'error' ? `${toolName} 执行未成功` : `已执行 ${toolName}`,
    ...(cleanedPreview && status !== 'running' ? { detail: truncateText(cleanedPreview, 72) } : {}),
  };
}

export function formatFriendlyError(raw: string): string {
  if (/AMBIGUOUS_OUTCOME/i.test(raw)) {
    return '写入操作超时且结果不确定，请先核对当前状态再决定是否重试。';
  }
  if (/CONCURRENCY_CONFLICT/i.test(raw)) {
    return '当前会话状态已被并发更新，请重试本轮操作。';
  }
  if (/401|invalid.*key|auth/i.test(raw)) {
    return 'API Key 无效或已过期，请用 /config 更新配置。';
  }
  if (/429|rate limit/i.test(raw)) {
    return '请求太频繁，稍等几秒再试。';
  }
  if (/timeout|timed out/i.test(raw)) {
    return '响应超时了，可以再试一次或切换模型。';
  }
  if (/SESSION_BUSY/i.test(raw)) {
    return '当前窗口还在回复上一条消息，等它完成或按 Esc 中断。';
  }
  return raw.replace(/^LLM API error \(\d+\):\s*/i, '');
}
