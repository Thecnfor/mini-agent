/**
 * L1 模型回放（MBT）：session_cas.qnt → InMemorySessionStore / SqliteSessionStore
 *
 * quint run --mbt 生成 CAS 操作 trace，经 @firfi/quint-connect 回放到真实存储：
 *   - handle 0/1 在 InMemory 下是同一存储的两个调用方；
 *     在 SQLite 下是两个独立连接（同一 WAL 数据库文件）。
 *   - 实现的版本号以「初始 version」为基准归一化（SQLite 初始 version=1，内存=0），
 *     这样两种实现共用同一份 0 起始的模型状态。
 *   - 每步之后比较完整状态：sessions.version / log、两个 handle 的 cachedVersion、nextMsgId。
 */
import { afterEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { z } from 'zod';
import { defineDriver, run, stateCheck } from '@firfi/quint-connect';
import { AgentError } from '../../src/types/errors.js';
import { InMemorySessionStore } from '../../src/session/memory-store.js';
import { SqliteSessionStore } from '../../src/session/sqlite-store.js';
import type { SessionRecord, SessionStore } from '../../src/session/types.js';
import { cleanupTempDirs, makeTempDir } from '../formal/_helpers.js';

const quintBin = path.resolve('node_modules/.bin/quint');
const SPEC = path.resolve('spec/quint/session_cas.qnt');
const USER = 'u1';
const SESSION = 's1';

const pickInt = z.union([z.number(), z.bigint()]).transform((v) => Number(v));

interface CasState {
  sessions: { version: number; log: number[] };
  handles: Array<{ h: number; cachedVersion: number }>;
  nextMsgId: number;
}

function msgRecord(id: string): SessionRecord {
  return {
    type: 'message',
    message: {
      id,
      turnId: 't1',
      role: 'user',
      content: `content-${id}`,
      timestamp: '2026-01-01T00:00:00.000Z',
    },
  };
}

const openStores: Array<{ close(): void }> = [];

afterEach(async () => {
  while (openStores.length > 0) {
    try {
      openStores.pop()!.close();
    } catch {
      // ignore close errors
    }
  }
  await cleanupTempDirs();
});

function createCasDriver(kind: 'memory' | 'sqlite', seen: Set<string>) {
  let stores!: [SessionStore, SessionStore];
  let initialVersion = 0;
  let nextSeq = 0;
  let cache: [number, number] = [0, 0];
  let snapshot: CasState = {
    sessions: { version: 0, log: [] },
    handles: [
      { h: 0, cachedVersion: 0 },
      { h: 1, cachedVersion: 0 },
    ],
    nextMsgId: 0,
  };

  async function refresh(): Promise<void> {
    const state = await stores[0].loadState(USER, SESSION);
    if (!state) throw new Error('session state missing after action');
    snapshot = {
      sessions: {
        version: state.version - initialVersion,
        log: state.messages.map((m) => Number(m.id.slice(1))),
      },
      handles: [
        { h: 0, cachedVersion: cache[0] },
        { h: 1, cachedVersion: cache[1] },
      ],
      nextMsgId: nextSeq,
    };
  }

  function handle(picks: { h: number }): 0 | 1 {
    if (picks.h !== 0 && picks.h !== 1) throw new Error(`bad handle ${picks.h}`);
    return picks.h;
  }

  return {
    async init() {
      seen.add('init');
      if (kind === 'memory') {
        const store = new InMemorySessionStore();
        stores = [store, store];
      } else {
        const dir = await makeTempDir('mini-agent-mbt-cas-');
        const a = new SqliteSessionStore(dir);
        const b = new SqliteSessionStore(dir);
        openStores.push(a, b);
        stores = [a, b];
      }
      const initial = await stores[0].getOrCreate(USER, SESSION);
      initialVersion = initial.version;
      nextSeq = 0;
      cache = [0, 0];
      await refresh();
    },
    async appendCas(picks: { h: number }) {
      seen.add('appendCas');
      const h = handle(picks);
      const expectedVersion = initialVersion + cache[h];
      const id = `m${nextSeq}`;
      await stores[h].append(USER, SESSION, msgRecord(id), { expectedVersion });
      nextSeq += 1;
      cache[h] = cache[h] + 1;
      await refresh();
    },
    async staleAppend(picks: { h: number }) {
      seen.add('staleAppend');
      const h = handle(picks);
      if (cache[h] >= snapshot.sessions.version) {
        throw new Error(`staleAppend(${h}) but cachedVersion is fresh`);
      }
      const id = `stale${nextSeq}`;
      let rejected = false;
      try {
        await stores[h].append(USER, SESSION, msgRecord(id), {
          expectedVersion: initialVersion + cache[h],
        });
      } catch (err) {
        if (!(err instanceof AgentError && err.code === 'CONCURRENCY_CONFLICT')) throw err;
        rejected = true;
      }
      if (!rejected) throw new Error(`staleAppend(${h}) unexpectedly succeeded`);
      const current = await stores[0].loadState(USER, SESSION);
      cache[h] = current!.version - initialVersion;
      await refresh();
    },
    async appendNoCas() {
      seen.add('appendNoCas');
      const id = `m${nextSeq}`;
      await stores[0].append(USER, SESSION, msgRecord(id));
      nextSeq += 1;
      await refresh();
    },
    async appendBatchCas(picks: { h: number }) {
      seen.add('appendBatchCas');
      const h = handle(picks);
      const expectedVersion = initialVersion + cache[h];
      const batch = [msgRecord(`m${nextSeq}`), msgRecord(`m${nextSeq + 1}`)];
      await stores[h].appendBatch!(USER, SESSION, batch, { expectedVersion });
      nextSeq += 2;
      cache[h] = cache[h] + 2;
      await refresh();
    },
    async staleBatchAppend(picks: { h: number }) {
      seen.add('staleBatchAppend');
      const h = handle(picks);
      if (cache[h] >= snapshot.sessions.version) {
        throw new Error(`staleBatchAppend(${h}) but cachedVersion is fresh`);
      }
      let rejected = false;
      try {
        await stores[h].appendBatch!(
          USER,
          SESSION,
          [msgRecord(`stale${nextSeq}`), msgRecord(`stale${nextSeq + 1}`)],
          { expectedVersion: initialVersion + cache[h] },
        );
      } catch (err) {
        if (!(err instanceof AgentError && err.code === 'CONCURRENCY_CONFLICT')) throw err;
        rejected = true;
      }
      if (!rejected) throw new Error(`staleBatchAppend(${h}) unexpectedly succeeded`);
      const current = await stores[0].loadState(USER, SESSION);
      cache[h] = current!.version - initialVersion;
      await refresh();
    },
    async reload(picks: { h: number }) {
      seen.add('reload');
      const h = handle(picks);
      const current = await stores[h].loadState(USER, SESSION);
      cache[h] = current!.version - initialVersion;
      await refresh();
    },
    getState(): CasState {
      return snapshot;
    },
  };
}

const casSchema = {
  init: {},
  appendCas: { h: pickInt },
  staleAppend: { h: pickInt },
  appendNoCas: { h: pickInt },
  appendBatchCas: { h: pickInt },
  staleBatchAppend: { h: pickInt },
  reload: { h: pickInt },
};

function deserializeState(raw: unknown): CasState {
  const r = raw as {
    sessions: Map<string, { version: bigint; log: bigint[] }>;
    handles: Map<bigint, { cachedVersion: bigint }>;
    nextMsgId: bigint;
  };
  const session = r.sessions.get(SESSION)!;
  const handles = [...r.handles.entries()]
    .map(([h, v]) => ({ h: Number(h), cachedVersion: Number(v.cachedVersion) }))
    .sort((a, b) => a.h - b.h);
  return {
    sessions: { version: Number(session.version), log: [...session.log].map(Number) },
    handles,
    nextMsgId: Number(r.nextMsgId),
  };
}

const compareCas = (spec: CasState, impl: CasState): boolean =>
  JSON.stringify(spec) === JSON.stringify(impl);

describe('MBT：session_cas.qnt 回放会话存储 CAS', () => {
  for (const kind of ['memory', 'sqlite'] as const) {
    it(`${kind}：随机 trace 回放后状态与模型完全一致`, async () => {
      const seen = new Set<string>();
      const result = await run({
        spec: SPEC,
        nTraces: 16,
        maxSteps: 12,
        maxSamples: 300,
        seed: '7',
        backend: 'typescript',
        quintBin,
        driver: defineDriver(casSchema, () => createCasDriver(kind, seen)),
        stateCheck: stateCheck(deserializeState, compareCas),
      });
      expect(result.tracesReplayed).toBeGreaterThan(0);
      for (const required of [
        'appendCas',
        'staleAppend',
        'appendNoCas',
        'appendBatchCas',
        'staleBatchAppend',
        'reload',
      ]) {
        expect(seen.has(required), `trace 未覆盖 ${required}`).toBe(true);
      }
    }, 180000);
  }
});
