import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryMemoryStore } from '../src/context/memory.js';
import { ToolExecutor } from '../src/tools/executor.js';
import { createMemoryTool } from '../src/tools/memory.js';
import { createReadDocsTool } from '../src/tools/read-docs.js';
import { ToolRegistry } from '../src/tools/registry.js';

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const baseCtx = {
  userId: 'alice',
  sessionId: 'win-1',
  turnId: 't1',
  traceId: 'tr1',
  signal: new AbortController().signal,
};

describe('memory tool & read_docs tool', () => {
  it('supports memory search/save/list/remove, enforces user isolation, and rejects secret-like content', async () => {
    const store = new InMemoryMemoryStore();
    const registry = new ToolRegistry().register(createMemoryTool(store)).freeze();
    const executor = new ToolExecutor(registry);

    const [saveRes, secretRes] = await executor.executeBatch(
      [
        {
          id: 'm1',
          name: 'memory',
          rawArguments: '{}',
          parsedArguments: { action: 'save', content: 'Prefers concise Chinese answers', source: 'preference' },
        },
        {
          id: 'm2',
          name: 'memory',
          rawArguments: '{}',
          parsedArguments: { action: 'save', content: 'api_key=sk-1234567890abcdefghijklmnop', source: 'fact' },
        },
      ],
      baseCtx,
    );

    expect(saveRes?.envelope.ok).toBe(true);
    expect(secretRes?.envelope).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED', retryable: false });

    const [searchAlice, listBob] = await Promise.all([
      executor.executeBatch(
        [{ id: 's1', name: 'memory', rawArguments: '{}', parsedArguments: { action: 'search', query: 'concise' } }],
        baseCtx,
      ),
      executor.executeBatch(
        [{ id: 'l1', name: 'memory', rawArguments: '{}', parsedArguments: { action: 'list' } }],
        { ...baseCtx, userId: 'bob' },
      ),
    ]);

    expect(searchAlice[0]?.envelope.text).toContain('Prefers concise Chinese answers');
    expect(listBob[0]?.envelope.text).toContain('No durable memories');

    const savedId = (await store.list('alice'))[0]!.id;
    const [removeRes] = await executor.executeBatch(
      [{ id: 'r1', name: 'memory', rawArguments: '{}', parsedArguments: { action: 'remove', id: savedId } }],
      baseCtx,
    );
    expect(removeRes?.envelope.ok).toBe(true);
    expect(await store.list('alice')).toHaveLength(0);
  });

  it('lists, reads with line ranges, searches docs, and blocks traversal/symlinks/sensitive files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mini-agent-docs-'));
    const outside = await mkdtemp(join(tmpdir(), 'mini-agent-outside-'));
    tempDirs.push(root, outside);

    await mkdir(join(root, 'docs'), { recursive: true });
    await writeFile(join(root, 'README.md'), '# Mini Agent\nLine 2\nLine 3\n', 'utf8');
    await writeFile(join(root, 'docs', 'guide.md'), '# Guide\nPrefix KV Cache\nIdempotency key\n', 'utf8');
    await writeFile(join(root, '.env'), 'LLM_API_KEY=secret', 'utf8');
    await writeFile(join(outside, 'secret.txt'), 'top-secret', 'utf8');
    await symlink(join(outside, 'secret.txt'), join(root, 'docs', 'escape.md'));

    const registry = new ToolRegistry()
      .register(createReadDocsTool({ workspaceRoot: root, allowedPaths: ['README.md', 'docs'] }))
      .freeze();
    const executor = new ToolExecutor(registry);

    const results = await executor.executeBatch(
      [
        { id: 'd1', name: 'read_docs', rawArguments: '{}', parsedArguments: { action: 'list' } },
        {
          id: 'd2',
          name: 'read_docs',
          rawArguments: '{}',
          parsedArguments: { action: 'read', path: 'README.md', startLine: 1, endLine: 2 },
        },
        {
          id: 'd3',
          name: 'read_docs',
          rawArguments: '{}',
          parsedArguments: { action: 'search', query: 'Idempotency' },
        },
        {
          id: 'd4',
          name: 'read_docs',
          rawArguments: '{}',
          parsedArguments: { action: 'read', path: '../outside/secret.txt' },
        },
        {
          id: 'd5',
          name: 'read_docs',
          rawArguments: '{}',
          parsedArguments: { action: 'read', path: '.env' },
        },
        {
          id: 'd6',
          name: 'read_docs',
          rawArguments: '{}',
          parsedArguments: { action: 'read', path: 'docs/escape.md' },
        },
      ],
      baseCtx,
    );

    expect(results[0]?.envelope.text).toContain('docs/guide.md');
    expect(results[0]?.envelope.text).not.toContain('escape.md');
    expect(results[1]?.envelope.text).toContain('L1: # Mini Agent');
    expect(results[1]?.envelope.text).toContain('pass startLine=3');
    expect(results[2]?.envelope.text).toContain('docs/guide.md:L3');
    expect(results[3]?.envelope).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(results[4]?.envelope).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(results[5]?.envelope).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
  });
});
