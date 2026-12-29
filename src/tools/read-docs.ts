import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { ToolError } from './errors.js';
import type { ToolDefinition } from './types.js';

export interface ReadDocsToolConfig {
  workspaceRoot: string;
  /** 暴露给工具的 workspaceRoot 相对路径（默认 ['README.md', 'docs']）。 */
  allowedPaths?: readonly string[];
  maxLinesPerRead?: number;
}

const BLOCKED_SEGMENT_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\.|$)/i,
  /^\.git$/i,
  /^node_modules$/i,
  /^data$/i,
  /\.enc\.json$/i,
  /\.(?:key|pem|p12|pfx)$/i,
];

function isBlockedPath(relPath: string): boolean {
  const parts = relPath.split(/[\\/]+/).filter(Boolean);
  return parts.some((part) => BLOCKED_SEGMENT_PATTERNS.some((p) => p.test(part)));
}

function isWithinRoot(target: string, root: string): boolean {
  if (target === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return target.startsWith(prefix);
}

async function resolveCanonicalRoots(
  workspaceRoot: string,
  allowedPaths: readonly string[],
): Promise<{ rootReal: string; allowedReal: string[] }> {
  const rootReal = await realpath(resolve(workspaceRoot));
  const allowedReal: string[] = [];

  for (const rel of allowedPaths) {
    if (!rel || rel.includes('\0') || isAbsolute(rel) || rel.includes('..')) continue;
    if (isBlockedPath(rel)) continue;
    try {
      const candidateReal = await realpath(join(rootReal, rel));
      if (isWithinRoot(candidateReal, rootReal) && !isBlockedPath(relative(rootReal, candidateReal))) {
        allowedReal.push(candidateReal);
      }
    } catch {
      // 干净跳过不存在的可选文档根目录。
    }
  }

  return { rootReal, allowedReal };
}

async function collectAllowedFiles(rootReal: string, allowedReal: readonly string[]): Promise<string[]> {
  const seen = new Set<string>();
  const files: string[] = [];

  const walk = async (absPath: string) => {
    const stat = await lstat(absPath).catch(() => null);
    if (!stat) return;

    const real = await realpath(absPath).catch(() => null);
    if (!real) return;
    if (!isWithinRoot(real, rootReal)) return;
    const rel = relative(rootReal, real);
    if (!rel || isBlockedPath(rel)) return;
    if (!allowedReal.some((allowed) => isWithinRoot(real, allowed))) return;

    if (stat.isFile() || (stat.isSymbolicLink() && (await lstat(real).catch(() => null))?.isFile())) {
      if (!seen.has(real)) {
        seen.add(real);
        files.push(real);
      }
      return;
    }

    if (stat.isDirectory()) {
      const entries = await readdir(real, { withFileTypes: true }).catch(() => []);
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (BLOCKED_SEGMENT_PATTERNS.some((p) => p.test(entry.name))) continue;
        await walk(join(real, entry.name));
      }
    }
  };

  for (const target of allowedReal) {
    await walk(target);
  }

  return files.sort((a, b) => relative(rootReal, a).localeCompare(relative(rootReal, b)));
}

async function resolveSafeTargetFile(
  requestedPath: string,
  rootReal: string,
  allowedReal: readonly string[],
): Promise<{ absPath: string; relPath: string }> {
  const trimmed = requestedPath.trim();
  if (!trimmed || trimmed.includes('\0') || isAbsolute(trimmed)) {
    throw new ToolError('PERMISSION_DENIED', `Path "${requestedPath}" is not permitted.`, {
      retryable: false,
      hint: 'Pass a relative path inside the allowed docs roots (use action="list" to see available files).',
    });
  }
  const normalizedSegments = trimmed.split(/[\\/]+/);
  if (normalizedSegments.includes('..')) {
    throw new ToolError('PERMISSION_DENIED', `Path traversal is blocked: "${requestedPath}".`, {
      retryable: false,
      hint: 'Use action="list" to see valid relative document paths.',
    });
  }
  if (isBlockedPath(trimmed)) {
    throw new ToolError('PERMISSION_DENIED', `Access to "${requestedPath}" is blocked by policy.`, {
      retryable: false,
    });
  }

  const candidate = resolve(rootReal, trimmed);
  let realTarget: string;
  try {
    realTarget = await realpath(candidate);
  } catch {
    throw new ToolError('NOT_FOUND', `Document "${requestedPath}" does not exist.`, {
      retryable: true,
      hint: 'Call action="list" to inspect available documents.',
    });
  }

  const relPath = relative(rootReal, realTarget);
  if (!isWithinRoot(realTarget, rootReal) || isBlockedPath(relPath)) {
    throw new ToolError('PERMISSION_DENIED', `Resolved path for "${requestedPath}" escapes allowed roots.`, {
      retryable: false,
    });
  }
  if (!allowedReal.some((allowed) => isWithinRoot(realTarget, allowed))) {
    throw new ToolError(
      'PERMISSION_DENIED',
      `Document "${requestedPath}" is outside allowed documentation roots.`,
      { retryable: false, hint: 'Call action="list" to see permitted documents.' },
    );
  }

  const stat = await lstat(realTarget);
  if (!stat.isFile()) {
    throw new ToolError('INVALID_ARGUMENTS', `"${requestedPath}" is not a regular file.`, {
      retryable: true,
      hint: 'Use action="list" to pick a specific file.',
    });
  }

  return { absPath: realTarget, relPath: relPath.split(sep).join('/') };
}

export const readDocsInputSchema = z
  .object({
    action: z
      .enum(['list', 'read', 'search'])
      .describe('Action on allowed project documentation: "list", "read" (by line range), or "search".'),
    path: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe('Required for action="read". Relative document path from action="list".'),
    startLine: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('Optional 1-indexed start line for action="read".'),
    endLine: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('Optional 1-indexed inclusive end line for action="read".'),
    query: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .optional()
      .describe('Required for action="search". Case-insensitive keyword or phrase.'),
    maxResults: z
      .number()
      .int()
      .min(1)
      .max(20)
      .default(8)
      .describe('Maximum matching lines returned for action="search".'),
  })
  .superRefine((val, ctx) => {
    if (val.action === 'read' && !val.path) {
      ctx.addIssue({
        code: 'custom',
        path: ['path'],
        message: 'Required when action is "read".',
      });
    }
    if (val.action === 'search' && !val.query) {
      ctx.addIssue({
        code: 'custom',
        path: ['query'],
        message: 'Required when action is "search".',
      });
    }
    if (val.startLine !== undefined && val.endLine !== undefined && val.endLine < val.startLine) {
      ctx.addIssue({
        code: 'custom',
        path: ['endLine'],
        message: 'endLine must be greater than or equal to startLine.',
      });
    }
  })
  .meta({
    examples: [
      { action: 'list' },
      { action: 'read', path: 'README.md', startLine: 1, endLine: 60 },
      { action: 'search', query: 'idempotency' },
    ],
  });

export function createReadDocsTool(config: ReadDocsToolConfig): ToolDefinition<typeof readDocsInputSchema> {
  const allowedPaths = config.allowedPaths ?? ['README.md', 'docs'];
  const maxLinesPerRead = Math.max(10, config.maxLinesPerRead ?? 120);

  return {
    name: 'read_docs',
    description:
      'Safely reads and searches allowlisted project documentation (README.md and docs/ by default). Use action="list" to discover files, action="read" with startLine/endLine for paginated slices, or action="search" for keyword matches. Strictly read-only and blocks path traversal or sensitive files.',
    inputSchema: readDocsInputSchema,
    sideEffect: 'read',
    idempotency: 'natural',
    idempotent: true,
    untrustedOutput: true,
    timeoutMs: 3_000,
    maxAutoRetries: 0,
    async execute(input) {
      const { rootReal, allowedReal } = await resolveCanonicalRoots(config.workspaceRoot, allowedPaths);

      if (input.action === 'list') {
        const files = await collectAllowedFiles(rootReal, allowedReal);
        if (files.length === 0) {
          return {
            data: { action: 'list', files: [] },
            text: 'No documentation files available in allowed roots.',
          };
        }
        const entries: Array<{ path: string; lines: number; heading?: string }> = [];
        for (const file of files) {
          const text = await readFile(file, 'utf8');
          const lines = text.split(/\r?\n/);
          const heading = lines.find((l) => l.trim().startsWith('#'))?.replace(/^#+\s*/, '').trim();
          entries.push({
            path: relative(rootReal, file).split(sep).join('/'),
            lines: lines.length,
            ...(heading ? { heading } : {}),
          });
        }
        const formatted = entries.map(
          (e) => `- ${e.path} (${e.lines} lines)${e.heading ? ` — ${e.heading}` : ''}`,
        );
        return {
          data: { action: 'list', files: entries },
          text: `Available documentation (${entries.length} files):\n${formatted.join('\n')}`,
        };
      }

      if (input.action === 'read') {
        const target = await resolveSafeTargetFile(input.path!, rootReal, allowedReal);
        const content = await readFile(target.absPath, 'utf8');
        const allLines = content.split(/\r?\n/);
        const totalLines = allLines.length;
        const startLine = Math.min(totalLines, Math.max(1, input.startLine ?? 1));
        const requestedEnd = input.endLine ?? startLine + maxLinesPerRead - 1;
        const endLine = Math.min(totalLines, Math.min(requestedEnd, startLine + maxLinesPerRead - 1));

        const numbered = [];
        for (let i = startLine - 1; i < endLine; i++) {
          numbered.push(`L${i + 1}: ${allLines[i] ?? ''}`);
        }
        const moreHint =
          endLine < totalLines
            ? `\n[showing lines ${startLine}-${endLine} of ${totalLines}; pass startLine=${endLine + 1} to continue]`
            : `\n[showing lines ${startLine}-${endLine} of ${totalLines}]`;

        return {
          data: {
            action: 'read',
            path: target.relPath,
            startLine,
            endLine,
            totalLines,
          },
          text: `${target.relPath}\n${numbered.join('\n')}${moreHint}`,
        };
      }

      // action === 'search' 分支
      const needle = input.query!.toLowerCase();
      const files = await collectAllowedFiles(rootReal, allowedReal);
      const matches: Array<{ path: string; line: number; text: string }> = [];

      for (const file of files) {
        if (matches.length >= input.maxResults) break;
        const rel = relative(rootReal, file).split(sep).join('/');
        if (isBlockedPath(basename(file))) continue;
        const content = await readFile(file, 'utf8');
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const lineText = lines[i] ?? '';
          if (lineText.toLowerCase().includes(needle)) {
            matches.push({
              path: rel,
              line: i + 1,
              text: lineText.trim().slice(0, 160),
            });
            if (matches.length >= input.maxResults) break;
          }
        }
      }

      if (matches.length === 0) {
        return {
          data: { action: 'search', query: input.query, matches: [] },
          text: `No matches found for "${input.query}" in allowed docs.`,
        };
      }

      const lines = matches.map((m) => `- ${m.path}:L${m.line} ${m.text}`);
      return {
        data: { action: 'search', query: input.query, matches },
        text: `Found ${matches.length} match(es) for "${input.query}":\n${lines.join('\n')}`,
      };
    },
  };
}
