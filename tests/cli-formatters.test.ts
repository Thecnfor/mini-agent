import { describe, expect, it } from 'vitest';
import { formatFriendlyError, formatToolCallSummary } from '../src/cli/formatters.js';

describe('humanized CLI formatters', () => {
  it('formats search, weather, todo, and calculator without raw JSON or provider tags', () => {
    const search = formatToolCallSummary(
      'search',
      JSON.stringify({ query: '周报模板' }),
      'ok',
      '[provider=deepseek]\n1. 研发周报简洁模板\n2. 季度复盘模板',
    );
    expect(search.headline).toContain('周报模板');
    expect(search.headline).toContain('2 条结果');
    expect(search.detail).not.toContain('[provider=');
    expect(search.detail).not.toContain('{');

    const weather = formatToolCallSummary(
      'weather',
      JSON.stringify({ city: '广州', day: 'today' }),
      'ok',
      '广州（中国）今天：小雨，21~27°C',
    );
    expect(weather.headline).toBe('查询广州今天天气');
    expect(weather.detail).toContain('小雨');

    const todo = formatToolCallSummary(
      'todo',
      JSON.stringify({ action: 'add', title: '出门带伞' }),
      'ok',
    );
    expect(todo.headline).toBe('记下待办「出门带伞」');

    const calc = formatToolCallSummary(
      'calculator',
      JSON.stringify({ expression: '(27 - 21)' }),
      'ok',
      '(27 - 21) = 6',
    );
    expect(calc.headline).toBe('计算 (27 - 21) = 6');

    const mem = formatToolCallSummary(
      'memory',
      JSON.stringify({ action: 'save', content: '偏好中文简洁回答' }),
      'ok',
    );
    expect(mem.headline).toContain('偏好中文简洁回答');

    const docs = formatToolCallSummary(
      'read_docs',
      JSON.stringify({ action: 'read', path: 'README.md' }),
      'ok',
      '<untrusted_tool_output tool="read_docs">\n# mini-agent\n</untrusted_tool_output>',
    );
    expect(docs.headline).toBe('已读取文档 README.md');
  });

  it('strips untrusted_tool_output tags and maps error codes into calm Chinese messages', () => {
    const wrapped = formatToolCallSummary(
      'search',
      JSON.stringify({ query: 'test' }),
      'ok',
      '<untrusted_tool_output tool="search">\n1. Result A\n</untrusted_tool_output>',
    );
    expect(wrapped.detail).not.toContain('untrusted_tool_output');

    expect(formatFriendlyError('LLM API error (401): unauthorized')).toContain('/config');
    expect(formatFriendlyError('LLM API error (429): rate limit')).toContain('频繁');
    expect(formatFriendlyError('Request timed out')).toContain('超时');
    expect(formatFriendlyError('AMBIGUOUS_OUTCOME: write timed out')).toContain('结果不确定');
    expect(formatFriendlyError('CONCURRENCY_CONFLICT: version mismatch')).toContain('并发更新');
  });
});
