import { Alert, Badge, PasswordInput, Select, Spinner, TextInput } from '@inkjs/ui';
import { Box, Text, useInput } from 'ink';
import { useEffect, useState } from 'react';
import {
  fetchAvailableModels,
  resolveModelContextWindowSync,
  type DetectedModelInfo,
} from '../../context/model-limits.js';
import { PROVIDER_PRESETS, type ProviderPresetId } from '../config.js';
import { maskSecret, type ConfigProfile } from '../secret-store.js';
import { formatTokens, GLYPHS, THEME } from '../theme.js';
import { ClickableBox } from './ClickableBox.js';

const MANUAL_OPTION = '__manual__';

export interface ProfileWizardResult {
  profile: ConfigProfile;
  saveEncrypted: boolean;
}

export interface SetupWizardProps {
  profiles: readonly ConfigProfile[];
  activeProfileId: string;
  allowCancel: boolean;
  configPath: string;
  onSelectProfile: (profileId: string) => void;
  onDeleteProfile: (profileId: string) => void;
  onCreateProfile: (result: ProfileWizardResult) => void;
  onCancel?: () => void;
}

type WizardMode = 'manage' | 'provider' | 'key' | 'baseURL' | 'probing' | 'model' | 'manualModel' | 'save';

export function SetupWizard({
  profiles,
  activeProfileId,
  allowCancel,
  configPath,
  onSelectProfile,
  onDeleteProfile,
  onCreateProfile,
  onCancel,
}: SetupWizardProps) {
  const [mode, setMode] = useState<WizardMode>(() => (profiles.length > 0 ? 'manage' : 'provider'));
  const [manageIdx, setManageIdx] = useState(() =>
    Math.max(0, profiles.findIndex((p) => p.id === activeProfileId)),
  );
  const [selectedPreset, setSelectedPreset] = useState<ProviderPresetId>('deepseek');
  const [apiKey, setApiKey] = useState('');
  const [baseURL, setBaseURL] = useState(PROVIDER_PRESETS[0]!.baseURL);
  const [detectedModels, setDetectedModels] = useState<DetectedModelInfo[]>([]);
  const [probedFromApi, setProbedFromApi] = useState(false);
  const [model, setModel] = useState(PROVIDER_PRESETS[0]!.defaultModel);
  const [profileName, setProfileName] = useState(PROVIDER_PRESETS[0]!.label);
  const [error, setError] = useState('');

  const activePreset = PROVIDER_PRESETS.find((p) => p.id === selectedPreset) ?? PROVIDER_PRESETS[0]!;

  // Auto-probe available models right after API key (and baseURL for custom) are entered
  useEffect(() => {
    if (mode !== 'probing') return;
    let cancelled = false;
    void fetchAvailableModels({ apiKey, baseURL }).then((found) => {
      if (cancelled) return;
      if (found.length > 0) {
        setDetectedModels(found);
        setProbedFromApi(true);
        setModel(found[0]!.id);
      } else {
        const fallback = activePreset.models.map((id) => {
          const win = resolveModelContextWindowSync({ model: id, baseURL });
          return { id, contextTokens: win.tokens, source: win.source };
        });
        setDetectedModels(fallback);
        setProbedFromApi(false);
        if (fallback[0]) setModel(fallback[0].id);
      }
      setMode('model');
    });
    return () => {
      cancelled = true;
    };
  }, [activePreset.models, apiKey, baseURL, mode]);

  useInput((input, key) => {
    if (key.escape) {
      setError('');
      if (mode === 'manage') {
        if (allowCancel) onCancel?.();
        return;
      }
      if (mode === 'provider') {
        if (profiles.length > 0) setMode('manage');
        else if (allowCancel) onCancel?.();
        return;
      }
      if (mode === 'key') setMode('provider');
      else if (mode === 'baseURL') setMode('key');
      else if (mode === 'probing' || mode === 'model') {
        setMode(activePreset.id === 'custom' ? 'baseURL' : 'key');
      } else if (mode === 'manualModel') setMode('model');
      else if (mode === 'save') setMode('model');
      return;
    }

    if (mode === 'manage') {
      if (input === 'a' || input === 'A') {
        setMode('provider');
        return;
      }
      if (profiles.length === 0) return;
      const clamped = Math.min(manageIdx, profiles.length - 1);
      if (key.upArrow) {
        setManageIdx((clamped - 1 + profiles.length) % profiles.length);
        return;
      }
      if (key.downArrow) {
        setManageIdx((clamped + 1) % profiles.length);
        return;
      }
      if (input === 'd' || input === 'D') {
        const target = profiles[clamped];
        if (target) {
          onDeleteProfile(target.id);
          setManageIdx((prev) => Math.max(0, Math.min(prev, profiles.length - 2)));
          if (profiles.length === 1) setMode('provider');
        }
        return;
      }
      if (key.return) {
        const target = profiles[clamped];
        if (target) onSelectProfile(target.id);
      }
    }
  });

  const stepIndex =
    mode === 'provider'
      ? 1
      : mode === 'key' || mode === 'baseURL'
        ? 2
        : mode === 'probing' || mode === 'model' || mode === 'manualModel'
          ? 3
          : 4;

  const modelOptions = [
    ...detectedModels.map((m) => ({
      label: `${m.id}  (${formatTokens(m.contextTokens)})`,
      value: m.id,
    })),
    { label: '手动输入其他模型名…', value: MANUAL_OPTION },
  ];

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={THEME.accent}
      paddingX={2}
      paddingY={1}
      marginY={1}
    >
      <Box justifyContent="space-between" marginBottom={1}>
        <Text color={THEME.accent} bold>
          {GLYPHS.brand} mini-agent · {mode === 'manage' ? '加密配置管理' : `配置模型 (${stepIndex}/4)`}
        </Text>
        <ClickableBox
          paddingX={1}
          hoverBackgroundColor={mode === 'manage' && allowCancel ? THEME.border : undefined}
          onClick={() => (mode === 'manage' && allowCancel ? onCancel?.() : undefined)}
        >
          {(hovered) => (
            <Text
              color={hovered && mode === 'manage' && allowCancel ? THEME.accent : THEME.textDim}
              bold={hovered && mode === 'manage' && allowCancel}
            >
              {mode === 'manage'
                ? 'Enter 切换 · a 新增 · d 删除 · Esc 关闭'
                : allowCancel || profiles.length > 0
                  ? 'Esc 返回上一步'
                  : 'conf 加密存储'}
            </Text>
          )}
        </ClickableBox>
      </Box>

      {mode === 'manage' ? (
        <Box flexDirection="column">
          <Text color={THEME.textMuted}>
            配置加密保存在 {configPath}（权限 0600，不写明文 .env）：
          </Text>
          <Box flexDirection="column" marginTop={1}>
            {profiles.map((p, idx) => {
              const selected = idx === Math.min(manageIdx, profiles.length - 1);
              const active = p.id === activeProfileId;
              const isDeepSeek = p.preset === 'deepseek' || p.baseURL.includes('deepseek.com');
              return (
                <ClickableBox
                  key={p.id}
                  justifyContent="space-between"
                  gap={2}
                  paddingX={1}
                  hoverBackgroundColor={THEME.border}
                  onClick={() => onSelectProfile(p.id)}
                >
                  {(hovered) => {
                    const activeLook = selected || hovered;
                    return (
                      <>
                        <Box gap={1}>
                          <Text color={activeLook ? THEME.accent : THEME.textDim}>
                            {activeLook ? GLYPHS.cursor : ' '}
                          </Text>
                          <Text color={active ? THEME.sage : THEME.textDim}>
                            {active ? GLYPHS.dotOn : GLYPHS.dotOff}
                          </Text>
                          <Text color={activeLook ? THEME.text : THEME.textMuted} bold={activeLook || active}>
                            {p.name}
                          </Text>
                          <Text color={THEME.textDim}>{p.model}</Text>
                          {isDeepSeek ? <Badge color="yellow">原生搜索</Badge> : null}
                        </Box>
                        <Text color={THEME.surfaceDim}>{maskSecret(p.apiKey)}</Text>
                      </>
                    );
                  }}
                </ClickableBox>
              );
            })}
          </Box>
          <Box marginTop={1}>
            <ClickableBox paddingX={1} hoverBackgroundColor={THEME.border} onClick={() => setMode('provider')}>
              {(hovered) => (
                <Text color={hovered ? THEME.accent : THEME.accentSoft} bold={hovered}>
                  + 添加新配置 (a)
                </Text>
              )}
            </ClickableBox>
          </Box>
        </Box>
      ) : null}

      {mode === 'provider' ? (
        <Box flexDirection="column" gap={1}>
          <Text color={THEME.textMuted}>选择模型服务商（只需填一个 API Key）：</Text>
          <Select
            options={PROVIDER_PRESETS.map((preset) => ({
              label: preset.badge ? `${preset.label}（${preset.badge}）` : preset.label,
              value: preset.id,
            }))}
            onChange={(val) => {
              const preset = PROVIDER_PRESETS.find((p) => p.id === val) ?? PROVIDER_PRESETS[0]!;
              setSelectedPreset(preset.id);
              setProfileName(preset.id === 'custom' ? '自定义配置' : preset.label);
              setBaseURL(preset.id === 'custom' ? 'https://' : preset.baseURL);
              setModel(preset.defaultModel);
              setApiKey('');
              setError('');
              setMode('key');
            }}
          />
        </Box>
      ) : null}

      {mode === 'key' ? (
        <Box flexDirection="column" gap={1}>
          <Text color={THEME.textMuted}>
            输入 {activePreset.label} 的 API Key（输入内容已隐藏，下一步自动探测模型）：
          </Text>
          <Box borderStyle="round" borderColor={THEME.borderFocus} paddingX={1} gap={1}>
            <Text color={THEME.accent}>{GLYPHS.prompt}</Text>
            <PasswordInput
              placeholder="粘贴或输入 API Key…"
              onSubmit={(val) => {
                if (!val.trim()) {
                  setError('请输入有效的 API Key');
                  return;
                }
                setApiKey(val.trim());
                setError('');
                setMode(activePreset.id === 'custom' ? 'baseURL' : 'probing');
              }}
            />
          </Box>
          <Text color={THEME.textDim}>Enter 继续 · Esc 返回</Text>
        </Box>
      ) : null}

      {mode === 'baseURL' ? (
        <Box flexDirection="column" gap={1}>
          <Text color={THEME.textMuted}>填写自定义接口地址（Base URL，填完自动探测模型列表）：</Text>
          <Box borderStyle="round" borderColor={THEME.borderFocus} paddingX={1} gap={1}>
            <Text color={THEME.accent}>{GLYPHS.prompt}</Text>
            <TextInput
              defaultValue={baseURL}
              placeholder="https://your-gateway.example.com/v1"
              onSubmit={(val) => {
                const next = val.trim();
                if (!next) {
                  setError('自定义接口需要填写 Base URL');
                  return;
                }
                setBaseURL(next);
                setError('');
                setMode('probing');
              }}
            />
          </Box>
          <Text color={THEME.textDim}>Enter 探测模型 · Esc 返回</Text>
        </Box>
      ) : null}

      {mode === 'probing' ? (
        <Box flexDirection="column" gap={1}>
          <Spinner label={`正在从 ${baseURL || activePreset.label} 自动探测可用模型…`} />
          <Text color={THEME.textDim}>Esc 返回上一步</Text>
        </Box>
      ) : null}

      {mode === 'model' ? (
        <Box flexDirection="column" gap={1}>
          <Box gap={1}>
            <Text color={THEME.textMuted}>直接选择要使用的模型：</Text>
            <Badge color={probedFromApi ? 'green' : 'yellow'}>
              {probedFromApi ? `已自动探测 ${detectedModels.length} 个` : '预设列表'}
            </Badge>
          </Box>
          <Select
            visibleOptionCount={8}
            options={modelOptions}
            onChange={(val) => {
              if (val === MANUAL_OPTION) {
                setMode('manualModel');
                return;
              }
              setModel(val);
              setProfileName(`${activePreset.id === 'custom' ? '自定义' : activePreset.label} · ${val}`);
              setError('');
              setMode('save');
            }}
          />
          {activePreset.id === 'deepseek' || baseURL.includes('deepseek.com') ? (
            <Badge color="yellow">已检测到 DeepSeek，将自动解锁原生联网搜索</Badge>
          ) : null}
        </Box>
      ) : null}

      {mode === 'manualModel' ? (
        <Box flexDirection="column" gap={1}>
          <Text color={THEME.textMuted}>手动输入模型 ID：</Text>
          <Box borderStyle="round" borderColor={THEME.borderFocus} paddingX={1} gap={1}>
            <Text color={THEME.accent}>{GLYPHS.prompt}</Text>
            <TextInput
              defaultValue={model}
              placeholder="如 deepseek-chat / gpt-4.1"
              onSubmit={(val) => {
                if (!val.trim()) {
                  setError('请输入模型名');
                  return;
                }
                const next = val.trim();
                setModel(next);
                setProfileName(`${activePreset.id === 'custom' ? '自定义' : activePreset.label} · ${next}`);
                setError('');
                setMode('save');
              }}
            />
          </Box>
          <Text color={THEME.textDim}>Enter 继续 · Esc 返回模型列表</Text>
        </Box>
      ) : null}

      {mode === 'save' ? (
        <Box flexDirection="column" gap={1}>
          <Text color={THEME.textMuted}>
            即将启用 {model}，选择保存方式（不会生成或修改 .env）：
          </Text>
          <Select
            options={[
              {
                label: '加密保存到 ./data/config.enc.json（下次免填）',
                value: 'encrypt',
              },
              {
                label: '仅本次会话使用（退出即忘，不落盘）',
                value: 'memory',
              },
            ]}
            onChange={(val) => {
              const profile: ConfigProfile = {
                id: `${activePreset.id}_${Date.now().toString(36)}`,
                name: profileName.trim() || activePreset.label,
                preset: activePreset.id,
                apiKey,
                baseURL,
                model,
                updatedAt: new Date().toISOString(),
              };
              onCreateProfile({
                profile,
                saveEncrypted: val === 'encrypt',
              });
            }}
          />
        </Box>
      ) : null}

      {error ? (
        <Box marginTop={1}>
          <Alert variant="error">{error}</Alert>
        </Box>
      ) : null}
    </Box>
  );
}
