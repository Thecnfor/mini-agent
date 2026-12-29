import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import writeFileAtomic from 'write-file-atomic';
import { countLines, truncate, utf8ByteLength } from 'truncate-budget';

export interface ToolArtifactStoreOptions {
  /** Directory that owns all spilled tool outputs (usually `<dataDir>/tool-output`). */
  rootDir: string;
  retentionMs?: number;
  maxFileBytes?: number;
  now?: () => number;
}

export interface StoredToolArtifact {
  id: string;
  uri: string;
  path: string;
  bytes: number;
  lines: number;
  createdAt: string;
  elidedBytes?: number;
}

export interface ReadToolArtifactOptions {
  /** 调用方 userId；产物带归属标记时必须匹配，否则按不存在处理。 */
  userId?: string;
  offset?: number;
  limit?: number;
  query?: string;
}

export interface ToolArtifactLine {
  number: number;
  text: string;
}

export interface ReadToolArtifactResult {
  id: string;
  uri: string;
  totalLines: number;
  totalBytes: number;
  startLine?: number;
  endLine?: number;
  nextOffset?: number;
  matches?: ToolArtifactLine[];
  lines?: ToolArtifactLine[];
}

interface ArtifactSidecar {
  id: string;
  userId?: string;
  createdAt: string;
  bytes: number;
  lines: number;
  elidedBytes?: number;
}

const ID_PATTERN = /^toolout_[a-zA-Z0-9_-]{8,64}$/;

export function isToolArtifactId(value: string): boolean {
  return ID_PATTERN.test(value);
}

/**
 * Persisted full tool outputs. Uses `write-file-atomic` for crash-safe writes
 * and `truncate-budget` for the 16 MiB artifact ceiling (head + tail retained).
 */
export class ToolArtifactStore {
  readonly rootDir: string;
  private readonly retentionMs: number;
  private readonly maxFileBytes: number;
  private readonly now: () => number;
  private cleanupAt = 0;

  constructor(options: ToolArtifactStoreOptions) {
    this.rootDir = resolve(options.rootDir);
    this.retentionMs = options.retentionMs ?? 7 * 24 * 60 * 60 * 1_000;
    this.maxFileBytes = options.maxFileBytes ?? 16 * 1024 * 1024;
    this.now = options.now ?? Date.now;
  }

  private pathFor(id: string, ext: 'txt' | 'json'): string {
    if (!isToolArtifactId(id)) throw new Error(`Invalid artifact id: ${id}`);
    return join(this.rootDir, `${id}.${ext}`);
  }

  async store(text: string, opts: { userId?: string } = {}): Promise<StoredToolArtifact> {
    await mkdir(this.rootDir, { recursive: true });
    await this.maybeCleanup();

    const nowMs = this.now();
    const id = `toolout_${nowMs.toString(36)}_${randomUUID().slice(0, 12)}`;
    const originalBytes = utf8ByteLength(text);
    let storedText = text;
    let elidedBytes: number | undefined;

    if (originalBytes > this.maxFileBytes) {
      const cut = truncate(text, {
        maxBytes: this.maxFileBytes,
        mode: 'head-tail',
        marker: '\n...[artifact truncated: size cap reached]...\n',
      });
      storedText = cut.text;
      elidedBytes = Math.max(0, originalBytes - utf8ByteLength(storedText));
    }

    const bytes = utf8ByteLength(storedText);
    const lines = countLines(storedText);
    const txtPath = this.pathFor(id, 'txt');
    const jsonPath = this.pathFor(id, 'json');
    const sidecar: ArtifactSidecar = {
      id,
      ...(opts.userId ? { userId: opts.userId } : {}),
      createdAt: new Date(nowMs).toISOString(),
      bytes,
      lines,
      ...(elidedBytes ? { elidedBytes } : {}),
    };

    await writeFileAtomic(txtPath, storedText, { encoding: 'utf8' });
    try {
      await writeFileAtomic(jsonPath, JSON.stringify(sidecar), { encoding: 'utf8' });
    } catch (err) {
      // 双写失败时回收已写入的正文，避免留下无归属信息的孤儿文件。
      await unlink(txtPath).catch(() => {});
      throw err;
    }

    return {
      id,
      uri: `toolout://${id}`,
      path: txtPath,
      bytes,
      lines,
      createdAt: sidecar.createdAt,
      ...(elidedBytes ? { elidedBytes } : {}),
    };
  }

  private async readSidecar(id: string): Promise<ArtifactSidecar | undefined> {
    try {
      const raw = await readFile(this.pathFor(id, 'json'), 'utf8');
      const parsed = JSON.parse(raw) as ArtifactSidecar;
      if (!parsed || typeof parsed !== 'object' || typeof parsed.bytes !== 'number') return undefined;
      return parsed;
    } catch {
      return undefined;
    }
  }

  async read(id: string, opts: ReadToolArtifactOptions = {}): Promise<ReadToolArtifactResult> {
    if (!isToolArtifactId(id)) throw new Error(`Invalid artifact id: ${id}`);
    // 多租户隔离：带归属标记的产物仅允许同一 userId 读取；越权与不存在不可区分。
    const sidecar = await this.readSidecar(id);
    // 历史/无归属标记的产物（sidecar 缺失或无 userId）保持兼容放行。
    if (sidecar?.userId !== undefined && sidecar.userId !== opts.userId) {
      throw new Error(`Artifact not found: ${id}`);
    }
    const text = await readFile(this.pathFor(id, 'txt'), 'utf8');
    const lines = text.length === 0 ? [] : text.split(/\r?\n/);
    const totalLines = lines.length;
    const totalBytes = utf8ByteLength(text);
    const uri = `toolout://${id}`;

    if (opts.query) {
      const needle = opts.query.toLowerCase();
      const max = Math.min(100, Math.max(1, opts.limit ?? 20));
      const matches: ToolArtifactLine[] = [];
      for (let i = 0; i < lines.length; i++) {
        if ((lines[i] ?? '').toLowerCase().includes(needle)) {
          matches.push({ number: i + 1, text: lines[i] ?? '' });
          if (matches.length >= max) break;
        }
      }
      return { id, uri, totalLines, totalBytes, matches };
    }

    const offset = Math.max(1, Math.floor(opts.offset ?? 1));
    const limit = Math.min(500, Math.max(1, Math.floor(opts.limit ?? 120)));
    const start = Math.min(offset, Math.max(1, totalLines));
    const end = Math.min(totalLines, start + limit - 1);
    const slice: ToolArtifactLine[] = [];
    for (let i = start; i <= end; i++) {
      slice.push({ number: i, text: lines[i - 1] ?? '' });
    }
    return {
      id,
      uri,
      totalLines,
      totalBytes,
      startLine: start,
      endLine: end,
      ...(end < totalLines ? { nextOffset: end + 1 } : {}),
      lines: slice,
    };
  }

  private async maybeCleanup(): Promise<void> {
    const now = this.now();
    if (now - this.cleanupAt < 60 * 60 * 1_000) return;
    this.cleanupAt = now;
    const entries = await readdir(this.rootDir).catch(() => []);
    for (const name of entries) {
      const full = join(this.rootDir, name);
      try {
        const statInfo = await stat(full);
        if (now - statInfo.mtimeMs > this.retentionMs) {
          await unlink(full);
        }
      } catch {
        // Best-effort cleanup only.
      }
    }
  }
}
