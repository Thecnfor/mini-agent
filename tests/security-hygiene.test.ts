import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9]{20,}\b/,
  /\bBearer\s+sk-[A-Za-z0-9_-]{10,}\b/,
  /\bOPENAI_API_KEY\s*=\s*["']?sk-[A-Za-z0-9_-]{10,}/,
  /\bLLM_API_KEY\s*=\s*["']?sk-[A-Za-z0-9_-]{10,}/,
];

async function collectFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

describe('security hygiene', () => {
  it('contains no hardcoded LLM API keys in source, docs, README, or .env.example', async () => {
    const root = resolve(process.cwd());
    const targets = [
      ...(await collectFiles(join(root, 'src'))),
      ...(await collectFiles(join(root, 'docs'))),
      join(root, 'README.md'),
      join(root, '.env.example'),
    ];

    for (const file of targets) {
      let text: string;
      try {
        text = await readFile(file, 'utf8');
      } catch {
        continue;
      }
      for (const pattern of SECRET_PATTERNS) {
        expect(text, `Potential secret found in ${file}`).not.toMatch(pattern);
      }
    }
  });

  it('keeps src/ free of mock LLM providers and removes hardware/ASR docs', async () => {
    const root = resolve(process.cwd());
    expect(existsSync(join(root, 'src', 'llm', 'mock-provider.ts'))).toBe(false);
    expect(existsSync(join(root, 'src', 'cli', 'demo.ts'))).toBe(false);
    expect(existsSync(join(root, 'docs', 'architecture-q7-voice-asr-gateway.md'))).toBe(false);

    const srcFiles = await collectFiles(join(root, 'src'));
    for (const file of srcFiles) {
      const text = await readFile(file, 'utf8');
      expect(text, `Unexpected mock provider in ${file}`).not.toContain('ScriptedMockProvider');
    }
  });
});
