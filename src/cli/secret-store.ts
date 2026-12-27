import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { resolve } from 'node:path';
import Conf from 'conf';

export type ProviderPresetId = 'deepseek' | 'openai' | 'custom';

export interface ConfigProfile {
  id: string;
  name: string;
  preset: ProviderPresetId;
  apiKey: string;
  baseURL: string;
  model: string;
  updatedAt: string;
}

export interface EncryptedConfigPayload {
  activeProfileId: string;
  profiles: ConfigProfile[];
}

export function getEncryptedConfigPath(dataDir: string): string {
  return resolve(dataDir, 'config.enc.json');
}

function safeUsername(): string {
  try {
    return userInfo().username;
  } catch {
    return process.env.USER ?? process.env.USERNAME ?? 'local';
  }
}

function buildEncryptionKey(dataDir: string): string {
  return `mini-agent:v1:${hostname()}:${safeUsername()}:${resolve(dataDir)}`;
}

function createConfStore(dataDir: string): Conf<EncryptedConfigPayload> {
  const cwd = resolve(dataDir);
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  return new Conf<EncryptedConfigPayload>({
    cwd,
    configName: 'config.enc',
    fileExtension: 'json',
    projectName: 'mini-agent',
    encryptionKey: buildEncryptionKey(dataDir),
    defaults: {
      activeProfileId: '',
      profiles: [],
    },
    clearInvalidConfig: false,
  });
}

export function maskSecret(secret: string): string {
  const trimmed = secret.trim();
  if (!trimmed) return '未设置';
  const chars = Array.from(trimmed);
  if (chars.length <= 8) return '••••••';
  return `${chars.slice(0, 3).join('')}••••${chars.slice(-4).join('')}`;
}

export function saveEncryptedConfig(dataDir: string, payload: EncryptedConfigPayload): string {
  const store = createConfStore(dataDir);
  store.set(payload);
  try {
    chmodSync(store.path, 0o600);
  } catch {
    // 在不支持 POSIX 权限位的文件系统上尽力而为。
  }
  return store.path;
}

export function loadEncryptedConfig(dataDir: string): EncryptedConfigPayload | null {
  const filePath = getEncryptedConfigPath(dataDir);
  if (!existsSync(filePath)) return null;

  try {
    const store = createConfStore(dataDir);
    const profiles = store.get('profiles');
    const activeProfileId = store.get('activeProfileId');
    if (!Array.isArray(profiles)) {
      throw new Error('配置结构不完整。');
    }
    return {
      activeProfileId: typeof activeProfileId === 'string' && activeProfileId
        ? activeProfileId
        : (profiles[0]?.id ?? ''),
      profiles,
    };
  } catch {
    throw new Error('加密配置文件解密失败（文件可能已被改动，或不在创建它的本机路径下）。');
  }
}

export function upsertEncryptedProfile(dataDir: string, profile: ConfigProfile): EncryptedConfigPayload {
  // 已存在加密配置文件时绝不吞掉解密错误，
  // 否则保存新 Profile 会静默覆盖全部既有配置。
  const existing = existsSync(getEncryptedConfigPath(dataDir))
    ? loadEncryptedConfig(dataDir)
    : null;

  const profiles = existing ? [...existing.profiles] : [];
  const idx = profiles.findIndex((p) => p.id === profile.id);
  if (idx >= 0) profiles[idx] = profile;
  else profiles.push(profile);

  const next: EncryptedConfigPayload = {
    activeProfileId: profile.id,
    profiles,
  };
  saveEncryptedConfig(dataDir, next);
  return next;
}

export function setActiveEncryptedProfile(
  dataDir: string,
  profileId: string,
): EncryptedConfigPayload | null {
  const existing = loadEncryptedConfig(dataDir);
  if (!existing) return null;
  if (!existing.profiles.some((p) => p.id === profileId)) return existing;
  const next: EncryptedConfigPayload = {
    activeProfileId: profileId,
    profiles: existing.profiles,
  };
  saveEncryptedConfig(dataDir, next);
  return next;
}

export function deleteEncryptedProfile(
  dataDir: string,
  profileId: string,
): EncryptedConfigPayload | null {
  const existing = loadEncryptedConfig(dataDir);
  if (!existing) return null;
  const remaining = existing.profiles.filter((p) => p.id !== profileId);
  const nextActive =
    existing.activeProfileId === profileId ? (remaining[0]?.id ?? '') : existing.activeProfileId;
  const next: EncryptedConfigPayload = {
    activeProfileId: nextActive,
    profiles: remaining,
  };
  saveEncryptedConfig(dataDir, next);
  return next;
}
