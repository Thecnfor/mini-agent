import chalk from 'chalk';
import { Marked } from 'marked';
import { markedTerminal } from 'marked-terminal';
import { THEME } from './theme.js';

const parserCache = new Map<number, Marked>();

function getParser(width: number): Marked {
  const bucket = Math.max(40, Math.floor(width / 4) * 4);
  const cached = parserCache.get(bucket);
  if (cached) return cached;

  const renderer = markedTerminal({
    width: bucket,
    reflowText: true,
    showSectionPrefix: false,
    tab: 2,
    firstHeading: chalk.hex(THEME.accent).bold.underline,
    heading: chalk.hex(THEME.accent).bold,
    strong: chalk.hex(THEME.text).bold,
    em: chalk.hex(THEME.textMuted).italic,
    del: chalk.hex(THEME.textDim).strikethrough,
    codespan: chalk.hex(THEME.accentSoft),
    code: chalk.hex(THEME.text),
    blockquote: chalk.hex(THEME.textMuted).italic,
    link: chalk.hex(THEME.accent).underline,
    href: chalk.hex(THEME.textDim),
    listitem: chalk.hex(THEME.text),
    tableOptions: {
      style: {
        head: ['yellow'],
        border: ['gray'],
      },
    },
  });

  const parser = new Marked(renderer as unknown as Parameters<typeof Marked.prototype.use>[0]);
  if (parserCache.size >= 6) {
    const oldest = parserCache.keys().next().value;
    if (oldest !== undefined) parserCache.delete(oldest);
  }
  parserCache.set(bucket, parser);
  return parser;
}

function closeOpenCodeFence(input: string): string {
  const fenceMatches = input.match(/(^|\n)```/g);
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    return `${input}\n\`\`\``;
  }
  return input;
}

export function renderMarkdownToAnsi(markdown: string, width = 80): string {
  if (!markdown.trim()) return '';
  const parser = getParser(width);
  const safeInput = closeOpenCodeFence(markdown);
  const rendered = parser.parse(safeInput, { async: false, gfm: true });
  return typeof rendered === 'string' ? rendered.trimEnd() : String(rendered).trimEnd();
}

export interface StreamingTailResult {
  text: string;
  hiddenLines: number;
}

/**
 * Renders only the bounded tail of a streaming Markdown buffer in O(1) time,
 * preventing O(N^2) re-parsing on long LLM answers while preserving open code fences.
 */
export function renderStreamingTailToAnsi(
  markdown: string,
  width: number,
  maxLines: number,
): StreamingTailResult {
  if (!markdown.trim() || maxLines <= 0) {
    return { text: '', hiddenLines: 0 };
  }

  const safeWidth = Math.max(40, width);
  const maxTailChars = Math.max(900, Math.min(2400, maxLines * safeWidth * 2));

  let rawTail = markdown;
  let hiddenLines = 0;

  if (markdown.length > maxTailChars) {
    let sliceStart = markdown.length - maxTailChars;
    const nextNewline = markdown.indexOf('\n', sliceStart);
    if (nextNewline !== -1 && nextNewline < markdown.length - 1) {
      sliceStart = nextNewline + 1;
    }

    const prefix = markdown.slice(0, sliceStart);
    const newlineMatches = prefix.match(/\n/g);
    hiddenLines = newlineMatches ? newlineMatches.length : 1;

    rawTail = markdown.slice(sliceStart);
    const prefixFences = prefix.match(/(^|\n)```/g);
    if (prefixFences && prefixFences.length % 2 === 1) {
      rawTail = `\`\`\`\n${rawTail}`;
    }
  }

  const rendered = renderMarkdownToAnsi(rawTail, safeWidth);
  if (!rendered) {
    return { text: '', hiddenLines };
  }

  const lines = rendered.split('\n');
  if (lines.length > maxLines) {
    hiddenLines += lines.length - maxLines;
    return {
      text: lines.slice(-maxLines).join('\n'),
      hiddenLines,
    };
  }

  return { text: rendered, hiddenLines };
}
