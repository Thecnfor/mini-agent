import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  deleteEncryptedProfile,
  getEncryptedConfigPath,
  loadEncryptedConfig,
  maskSecret,
  setActiveEncryptedProfile,
  upsertEncryptedProfile,
} from '../src/cli/secret-store.js';

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('conf-backed encrypted multi-profile config store', () => {
  it('encrypts API keys on disk, never stores plaintext, and detects tampering', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mini-agent-enc-'));
    tempDirs.push(dir);

    const secretA = 'test-alpha-secret-value-9876';
    const secretB = 'test-beta-secret-value-1234';

    upsertEncryptedProfile(dir, {
      id: 'ds_1',
      name: 'DeepSeek 主力',
      preset: 'deepseek',
      apiKey: secretA,
      baseURL: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      updatedAt: '2026-12-25T00:00:00Z',
    });
    upsertEncryptedProfile(dir, {
      id: 'oa_1',
      name: 'OpenAI 备用',
      preset: 'openai',
      apiKey: secretB,
      baseURL: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      updatedAt: '2026-12-25T00:01:00Z',
    });

    const encPath = getEncryptedConfigPath(dir);
    const rawDisk = await readFile(encPath, 'utf8');
    expect(rawDisk).not.toContain(secretA);
    expect(rawDisk).not.toContain(secretB);

    const loaded = loadEncryptedConfig(dir);
    expect(loaded?.profiles).toHaveLength(2);
    expect(loaded?.activeProfileId).toBe('oa_1');

    const switched = setActiveEncryptedProfile(dir, 'ds_1');
    expect(switched?.activeProfileId).toBe('ds_1');

    const afterDelete = deleteEncryptedProfile(dir, 'ds_1');
    expect(afterDelete?.profiles).toHaveLength(1);
    expect(afterDelete?.activeProfileId).toBe('oa_1');

    expect(maskSecret(secretA)).toBe('tes••••9876');
    expect(maskSecret('short')).toBe('••••••');

    // Corrupt encrypted payload -> must fail decryption safely AND refuse to overwrite/wipe existing file
    await writeFile(encPath, `corrupted:${rawDisk.slice(0, 20)}`, 'utf8');
    expect(() => loadEncryptedConfig(dir)).toThrow(/解密失败/);
    expect(() =>
      upsertEncryptedProfile(dir, {
        id: 'new_1',
        name: 'Should Fail',
        preset: 'openai',
        apiKey: 'test-never-saved',
        baseURL: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        updatedAt: '2026-12-25T00:02:00Z',
      }),
    ).toThrow(/解密失败/);
  });
});
