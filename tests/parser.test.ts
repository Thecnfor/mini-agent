import { describe, expect, it } from 'vitest';
import { parseAssistantOutput, ThinkTagStreamSplitter } from '../src/llm/parser.js';

describe('parseAssistantOutput', () => {
  it('extracts native reasoning_content separately from visible content', () => {
    const parsed = parseAssistantOutput('Final reply.', 'Step 1: check weather.');
    expect(parsed.content).toBe('Final reply.');
    expect(parsed.thinking).toBe('Step 1: check weather.');
    expect(parsed.toolCalls).toEqual([]);
  });

  it('strips single and multiple <think> blocks from content', () => {
    const parsed = parseAssistantOutput(
      '<think>First thought</think>Hello <think>Second thought</think>world!',
      undefined,
    );
    expect(parsed.content).toBe('Hello world!');
    expect(parsed.thinking).toBe('First thought\n\nSecond thought');
  });

  it('handles unclosed <think> block without leaking thoughts to user content', () => {
    const parsed = parseAssistantOutput('Answer prefix <think>unfinished reasoning', undefined);
    expect(parsed.content).toBe('Answer prefix');
    expect(parsed.thinking).toBe('unfinished reasoning');
  });

  it('preserves malformed tool call JSON as parseError instead of throwing', () => {
    const parsed = parseAssistantOutput('', undefined, [
      { id: 'c1', name: 'calculator', arguments: '{not-valid-json' },
      { id: 'c2', name: 'todo', arguments: '' },
    ]);
    expect(parsed.toolCalls).toHaveLength(2);
    expect(parsed.toolCalls[0]?.parseError).toMatch(/Invalid JSON arguments/);
    expect(parsed.toolCalls[1]?.parsedArguments).toEqual({});
  });
});

describe('ThinkTagStreamSplitter', () => {
  it('splits <think>...</think> across arbitrary small chunk boundaries', () => {
    const thinking: string[] = [];
    const content: string[] = [];
    const splitter = new ThinkTagStreamSplitter((delta) => {
      if (delta.type === 'thinking_delta') thinking.push(delta.text);
      else content.push(delta.text);
    });

    const source = 'Hi <think>step 1\nstep 2</think>done!';
    for (let i = 0; i < source.length; i += 2) {
      splitter.push(source.slice(i, i + 2));
    }
    splitter.flush();

    expect(thinking.join('')).toBe('step 1\nstep 2');
    expect(content.join('')).toBe('Hi done!');
  });

  it('flushes unclosed <think> content safely as thinking without leaking to content', () => {
    const thinking: string[] = [];
    const content: string[] = [];
    const splitter = new ThinkTagStreamSplitter((delta) => {
      if (delta.type === 'thinking_delta') thinking.push(delta.text);
      else content.push(delta.text);
    });

    splitter.push('Prefix ');
    splitter.push('<thi');
    splitter.push('nk>private reasoning');
    splitter.flush();

    expect(content.join('')).toBe('Prefix ');
    expect(thinking.join('')).toBe('private reasoning');
  });

  it('passes through normal text and isolated < characters unchanged', () => {
    const thinking: string[] = [];
    const content: string[] = [];
    const splitter = new ThinkTagStreamSplitter((delta) => {
      if (delta.type === 'thinking_delta') thinking.push(delta.text);
      else content.push(delta.text);
    });

    splitter.push('a < b and c <t d');
    splitter.flush();

    expect(thinking).toEqual([]);
    expect(content.join('')).toBe('a < b and c <t d');
  });
});
