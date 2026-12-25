import dotenv from 'dotenv';
import {
  resolveModelContextWindowSync,
  type ResolvedContextWindow,
} from '../context/model-limits.js';
import { OpenAICompatibleProvider } from '../llm/openai-provider.js';
import { getSearchBackendLabel, isDeepSeekConfig } from '../llm/provider-detection.js';
import { AgentRuntime } from '../runtime/agent.js';
import { createSqliteStores } from '../storage/factory.js';
import { calculatorTool } from '../tools/calculator.js';
import { createMemoryTool } from '../tools/memory.js';
import { createReadDocsTool } from '../tools/read-docs.js';
import { ToolRegistry } from '../tools/registry.js';
import { createSearchTool } from '../tools/search.js';
import { todoTool } from '../tools/todo.js';
import { createWeatherTool } from '../tools/weather.js';
import {
  loadEncryptedConfig,
  type ConfigProfile,
  type ProviderPresetId,
} from './secret-store.js';

export type { ProviderPresetId, ConfigProfile };

export interface ProviderPreset {
  id: ProviderPresetId;
  label: string;
  badge?: string;
  baseURL: string;
  defaultModel: string;
  models: readonly string[];
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    badge: '自动解锁原生联网搜索',
    baseURL: 'https://api.deepseek.com',
    defaultModel: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    baseURL: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    models: ['gpt-4o-mini', 'gpt-4o'],
  },
  {
    id: 'custom',
    label: '自定义 OpenAI 兼容接口',
    baseURL: '',
    defaultModel: '',
    models: [],
  },
];

export interface CliRuntimeConfig {
  apiKey: string;
  baseURL?: string;
  model: string;
  userId: string;
  dataDir: string;
  contextBudget: number;
  contextBudgetOverride?: number;
  contextWindow: ResolvedContextWindow;
  profileName?: string;
}

export interface AgentBundle {
  agent: AgentRuntime;
  searchBackend: 'DeepSeek Search' | 'Web Search';
  close: () => void;
}

export interface InitialConfigResolution {
  config: CliRuntimeConfig;
  profiles: ConfigProfile[];
  activeProfileId: string;
  configSource: 'env' | 'encrypted' | 'none';
  configError?: string;
}

/** Read-only loader for optional environment override via dotenv (never writes .env). */
export function loadDotEnvIfPresent(envPath: string): void {
  dotenv.config({ path: envPath, quiet: true });
}

export function resolveInitialRuntimeConfig(opts: {
  dataDir: string;
  userId: string;
  contextBudgetOverride?: number;
}): InitialConfigResolution {
  let profiles: ConfigProfile[] = [];
  let activeProfileId = '';
  let configError: string | undefined;

  try {
    const stored = loadEncryptedConfig(opts.dataDir);
    if (stored) {
      profiles = stored.profiles;
      activeProfileId = stored.activeProfileId;
    }
  } catch (err) {
    configError = err instanceof Error ? err.message : String(err);
  }

  // 1. Explicit environment variable override (useful for CI / live smoke tests)
  const envKey = process.env.LLM_API_KEY?.trim() ?? '';
  if (envKey) {
    const envBaseURL = process.env.LLM_BASE_URL?.trim() || undefined;
    const defaultModel = isDeepSeekConfig({ baseURL: envBaseURL }) ? 'deepseek-chat' : 'gpt-4o-mini';
    const envModel = process.env.LLM_MODEL?.trim() || defaultModel;
    const contextWindow = resolveModelContextWindowSync({
      model: envModel,
      baseURL: envBaseURL,
      overrideTokens: opts.contextBudgetOverride,
    });
    return {
      config: {
        apiKey: envKey,
        baseURL: envBaseURL,
        model: envModel,
        userId: opts.userId,
        dataDir: opts.dataDir,
        contextBudget: contextWindow.tokens,
        contextBudgetOverride: opts.contextBudgetOverride,
        contextWindow,
        profileName: '环境变量覆盖',
      },
      profiles,
      activeProfileId,
      configSource: 'env',
      ...(configError ? { configError } : {}),
    };
  }

  // 2. Encrypted multi-profile store (./data/config.enc.json)
  const activeProfile =
    profiles.find((p) => p.id === activeProfileId) ?? profiles[0];
  if (activeProfile && activeProfile.apiKey.trim()) {
    const baseURL = activeProfile.baseURL.trim() || undefined;
    const contextWindow = resolveModelContextWindowSync({
      model: activeProfile.model,
      baseURL,
      overrideTokens: opts.contextBudgetOverride,
    });
    return {
      config: {
        apiKey: activeProfile.apiKey,
        baseURL,
        model: activeProfile.model,
        userId: opts.userId,
        dataDir: opts.dataDir,
        contextBudget: contextWindow.tokens,
        contextBudgetOverride: opts.contextBudgetOverride,
        contextWindow,
        profileName: activeProfile.name,
      },
      profiles,
      activeProfileId: activeProfile.id,
      configSource: 'encrypted',
      ...(configError ? { configError } : {}),
    };
  }

  // 3. Unconfigured -> open SetupWizard
  const defaultWin = resolveModelContextWindowSync({
    model: 'deepseek-chat',
    baseURL: 'https://api.deepseek.com',
    overrideTokens: opts.contextBudgetOverride,
  });
  return {
    config: {
      apiKey: '',
      baseURL: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      userId: opts.userId,
      dataDir: opts.dataDir,
      contextBudget: defaultWin.tokens,
      contextBudgetOverride: opts.contextBudgetOverride,
      contextWindow: defaultWin,
    },
    profiles,
    activeProfileId,
    configSource: 'none',
    ...(configError ? { configError } : {}),
  };
}

export function createAgentBundle(config: CliRuntimeConfig): AgentBundle {
  const stores = createSqliteStores(config.dataDir);
  const searchBackend = getSearchBackendLabel({
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    model: config.model,
  });

  const registry = new ToolRegistry()
    .register(calculatorTool)
    .register(
      createSearchTool({
        apiKey: config.apiKey,
        baseURL: config.baseURL,
        model: config.model,
      }),
    )
    .register(createWeatherTool())
    .register(todoTool)
    .register(createMemoryTool(stores.memoryStore))
    .register(
      createReadDocsTool({
        workspaceRoot: process.cwd(),
        allowedPaths: ['README.md', 'docs'],
      }),
    )
    .freeze();

  const llmProvider = new OpenAICompatibleProvider({
    apiKey: config.apiKey,
    baseURL: config.baseURL?.trim() || undefined,
    model: config.model,
  });

  const agent = new AgentRuntime({
    llmProvider,
    toolRegistry: registry,
    sessionStore: stores.sessionStore,
    idempotencyStore: stores.idempotencyStore,
    memoryProvider: stores.memoryStore,
    traceSink: stores.traceStore,
    traceReader: stores.traceStore,
    retainReasoningInTurn: 'auto',
    compaction: {
      contextBudgetTokens: config.contextBudget,
      mode: 'llm',
    },
  });

  return { agent, searchBackend, close: stores.close };
}
