import dotenv from 'dotenv';
import {
  fetchAvailableModels,
  resolveModelContextWindowSync,
  type ResolvedContextWindow,
} from '../context/model-limits.js';
import { OpenAICompatibleProvider } from '../llm/openai-provider.js';
import { getSearchBackendLabel } from '../llm/provider-detection.js';
import { AgentRuntime } from '../runtime/agent.js';
import { createCodeModeTool } from '../tools/code-mode.js';
import { readToolOutputTool } from '../tools/read-tool-output.js';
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
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    badge: '自动解锁原生联网搜索',
    baseURL: 'https://api.deepseek.com',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    baseURL: 'https://api.openai.com/v1',
  },
  {
    id: 'custom',
    label: '自定义 OpenAI 兼容接口',
    baseURL: '',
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

/** 只读加载可选的 .env 环境变量覆盖（绝不写 .env）。 */
export function loadDotEnvIfPresent(envPath: string): void {
  dotenv.config({ path: envPath, quiet: true });
}

export async function resolveInitialRuntimeConfig(opts: {
  dataDir: string;
  userId: string;
  contextBudgetOverride?: number;
}): Promise<InitialConfigResolution> {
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

  // 1. 显式环境变量覆盖（便于 CI / 真实接口冒烟测试）
  const envKey = process.env.LLM_API_KEY?.trim() ?? '';
  if (envKey) {
    const envBaseURL = process.env.LLM_BASE_URL?.trim() || undefined;
    let envModel = process.env.LLM_MODEL?.trim() || '';
    if (!envModel) {
      const detected = await fetchAvailableModels({ apiKey: envKey, baseURL: envBaseURL });
      envModel = detected[0]?.id ?? '';
    }
    if (envModel) {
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
    configError ??=
      '环境变量 LLM_API_KEY 已设置，但未指定 LLM_MODEL 且自动探测模型失败；请设置 LLM_MODEL 或使用配置向导。';
  }

  // 2. 加密多 Profile 配置存储（./data/config.enc.json）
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

  // 3. 未配置 -> 打开 SetupWizard
  const defaultWin = resolveModelContextWindowSync({
    model: '',
    baseURL: 'https://api.deepseek.com',
    overrideTokens: opts.contextBudgetOverride,
  });
  return {
    config: {
      apiKey: '',
      baseURL: 'https://api.deepseek.com',
      model: '',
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
    .register(readToolOutputTool)
    .register(createCodeModeTool())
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
    dataDir: config.dataDir,
    compaction: {
      contextBudgetTokens: config.contextBudget,
      mode: 'llm',
    },
  });

  return { agent, searchBackend, close: stores.close };
}
