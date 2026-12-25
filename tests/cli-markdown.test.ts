import { describe, expect, it } from 'vitest';
import { isPointStrictlyInsideRect } from '../src/cli/components/ClickableBox.js';
import { renderMarkdownToAnsi, renderStreamingTailToAnsi } from '../src/cli/markdown.js';

describe('renderMarkdownToAnsi', () => {
  it('renders headings, bold, inline code, lists, and tables', () => {
    const md = [
      '# 标题一',
      '',
      '这是 **粗体** 和 `code` 示例。',
      '',
      '- 项目 A',
      '- 项目 B',
      '',
      '| 列1 | 列2 |',
      '| --- | --- |',
      '| 值1 | 值2 |',
    ].join('\n');

    const output = renderMarkdownToAnsi(md, 80);
    expect(output).toContain('标题一');
    expect(output).toContain('粗体');
    expect(output).toContain('code');
    expect(output).toContain('项目 A');
    expect(output).toContain('列1');
    expect(output).toContain('值2');
  });

  it('renders fenced code blocks safely including unclosed streaming fences', () => {
    const partial = '说明如下：\n```ts\nconst answer = 42;\nconsole.log(answer);';
    const output = renderMarkdownToAnsi(partial, 80);
    expect(output).toContain('说明如下');
    expect(output).toContain('const answer = 42;');
    expect(output).toContain('console.log(answer);');
  });
});

describe('renderStreamingTailToAnsi', () => {
  it('returns empty output when buffer is empty or maxLines <= 0', () => {
    expect(renderStreamingTailToAnsi('', 80, 10)).toEqual({ text: '', hiddenLines: 0 });
    expect(renderStreamingTailToAnsi('hello', 80, 0)).toEqual({ text: '', hiddenLines: 0 });
  });

  it('renders only a bounded tail of a 50KB streaming response quickly', () => {
    const lines = Array.from({ length: 1200 }, (_, i) => `第 ${i + 1} 行：一段较长的流式输出内容，包含 **加粗** 与 \`code_${i}\``);
    const hugeMarkdown = lines.join('\n');
    expect(hugeMarkdown.length).toBeGreaterThan(50_000);

    const started = performance.now();
    const tail = renderStreamingTailToAnsi(hugeMarkdown, 80, 12);
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(150);
    expect(tail.hiddenLines).toBeGreaterThan(1000);
    expect(tail.text.split('\n').length).toBeLessThanOrEqual(12);
    expect(tail.text).toContain('1200');
  });

  it('preserves open fenced code blocks across the tail slice boundary', () => {
    const intro = '开场说明\n'.repeat(200);
    const codeLines = Array.from({ length: 120 }, (_, i) => `const item_${i} = ${i};`).join('\n');
    const markdown = `${intro}\`\`\`ts\n${codeLines}`;

    const tail = renderStreamingTailToAnsi(markdown, 80, 10);
    expect(tail.hiddenLines).toBeGreaterThan(0);
    expect(tail.text).toContain('item_119');
    expect(tail.text).not.toContain('```');
  });
});

describe('isPointStrictlyInsideRect', () => {
  const row1 = { left: 1, top: 5, right: 40, bottom: 6 };
  const row2 = { left: 1, top: 6, right: 40, bottom: 7 };

  it('uses half-open bounds so adjacent rows never overlap', () => {
    expect(isPointStrictlyInsideRect(1, 5, row1)).toBe(true);
    expect(isPointStrictlyInsideRect(39, 5, row1)).toBe(true);
    expect(isPointStrictlyInsideRect(40, 5, row1)).toBe(false);
    expect(isPointStrictlyInsideRect(10, 6, row1)).toBe(false);
    expect(isPointStrictlyInsideRect(10, 6, row2)).toBe(true);
    expect(isPointStrictlyInsideRect(10, 7, row2)).toBe(false);
    expect(isPointStrictlyInsideRect(10, 5, undefined)).toBe(false);
  });
});
