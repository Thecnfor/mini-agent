import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractMemorableNote } from '../src/context/memory.js';
import { SqliteMemoryStore } from '../src/context/sqlite-memory.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('SqliteMemoryStore with FTS5 bm25()', () => {
  it('persists, deduplicates, recalls Chinese and English memories across reopen, and syncs deletion triggers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mini-agent-mem-'));
    tempDirs.push(dir);

    const store = new SqliteMemoryStore(dir);
    try {
      const m1 = await store.remember('alice', '用户偏好简洁的中文回答', 'preference');
      const dup = await store.remember('alice', '用户偏好简洁的中文回答', 'preference');
      expect(dup.id).toBe(m1.id);

      const m2 = await store.remember('alice', 'Backend team uses TypeScript and Vitest', 'fact');
      await store.remember('alice', '喜欢广州早茶和清淡饮食', 'preference');
      await store.remember('bob', 'Bob prefers verbose English answers', 'preference');

      const zhHits = await store.recall({
        userId: 'alice',
        sessionId: 'w1',
        query: '请用简洁中文总结',
        turnIndex: 1,
      });
      expect(zhHits.length).toBeGreaterThan(0);
      expect(zhHits[0]?.content).toContain('简洁的中文');

      // Ensure punctuation/FTS5 operators never throw syntax errors.
      const enHits = await store.recall({
        userId: 'alice',
        sessionId: 'w1',
        query: 'what does backend use for TypeScript? (vitest OR jest)',
        turnIndex: 1,
      });
      expect(enHits[0]?.content).toContain('TypeScript');

      // Cross-user isolation
      const bobList = await store.list('bob');
      expect(bobList).toHaveLength(1);
      expect(bobList[0]?.content).toContain('Bob');

      expect(await store.remove('alice', m2.id)).toBe(true);
    } finally {
      store.close();
    }

    // Reopen SQLite DB from disk and verify FTS5 delete trigger stayed in sync.
    const reloaded = new SqliteMemoryStore(dir);
    try {
      const afterReload = await reloaded.list('alice');
      expect(afterReload).toHaveLength(2);
      const removedHits = await reloaded.recall({
        userId: 'alice',
        sessionId: 'w2',
        query: 'TypeScript Vitest',
        turnIndex: 1,
      });
      expect(removedHits).toHaveLength(0);
    } finally {
      reloaded.close();
    }
  });

  it('extracts explicit preference and fact notes while ignoring ordinary questions', () => {
    expect(extractMemorableNote('记住：我周末不接工作电话')?.source).toBe('fact');
    expect(extractMemorableNote('以后请用简短中文回答')?.source).toBe('preference');
    expect(extractMemorableNote('Remember that I live in Guangzhou')?.source).toBe('fact');
    expect(extractMemorableNote('今天广州天气怎么样？')).toBeNull();
    expect(extractMemorableNote('帮我算一下 12 * 34')).toBeNull();
  });
});
