import { Badge, Select, Spinner, TextInput } from '@inkjs/ui';
import { Box, Text, useInput } from 'ink';
import { useEffect, useState } from 'react';
import {
  fetchAvailableModels,
  resolveModelContextWindowSync,
  type DetectedModelInfo,
} from '../../context/model-limits.js';
import { PROVIDER_PRESETS } from '../config.js';
import { formatTokens, GLYPHS, THEME } from '../theme.js';
import { ClickableBox } from './ClickableBox.js';

const MANUAL_OPTION = '__manual__';

export interface ModelPickerOverlayProps {
  apiKey: string;
  baseURL?: string;
  currentModel: string;
  onSelectModel: (model: string, contextTokens?: number) => void;
  onClose: () => void;
}

export function ModelPickerOverlay({
  apiKey,
  baseURL,
  currentModel,
  onSelectModel,
  onClose,
}: ModelPickerOverlayProps) {
  const [loading, setLoading] = useState(true);
  const [models, setModels] = useState<DetectedModelInfo[]>([]);
  const [probedFromApi, setProbedFromApi] = useState(false);
  const [manualMode, setManualMode] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetchAvailableModels({ apiKey, baseURL }).then((found) => {
      if (cancelled) return;
      if (found.length > 0) {
        setModels(found);
        setProbedFromApi(true);
      } else {
        const preset = PROVIDER_PRESETS.find(
          (p) => p.baseURL && baseURL?.includes(p.baseURL.replace(/^https?:\/\//, '')),
        );
        const fallbackIds = Array.from(
          new Set([currentModel, ...(preset?.models ?? [])].filter(Boolean)),
        );
        setModels(
          fallbackIds.map((id) => {
            const win = resolveModelContextWindowSync({ model: id, baseURL });
            return { id, contextTokens: win.tokens, source: win.source };
          }),
        );
        setProbedFromApi(false);
      }
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [apiKey, baseURL, currentModel]);

  useInput((_input, key) => {
    if (key.escape) {
      if (manualMode) setManualMode(false);
      else onClose();
    }
  });

  const options = [
    ...models.map((m) => ({
      label: `${m.id === currentModel ? `${GLYPHS.dotOn} ` : '  '}${m.id}  (${formatTokens(m.contextTokens)})`,
      value: m.id,
    })),
    { label: '  手动输入其他模型名…', value: MANUAL_OPTION },
  ];

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={THEME.accent} paddingX={2} paddingY={1}>
      <Box justifyContent="space-between" marginBottom={1}>
        <Box gap={1}>
          <Text color={THEME.accent} bold>
            {GLYPHS.brand} 选择模型
          </Text>
          {!loading ? (
            <Badge color={probedFromApi ? 'green' : 'yellow'}>
              {probedFromApi ? `已探测 ${models.length} 个` : '预设候选'}
            </Badge>
          ) : null}
        </Box>
        <ClickableBox paddingX={1} hoverBackgroundColor={THEME.border} onClick={onClose}>
          {(hovered) => (
            <Text color={hovered ? THEME.accent : THEME.textDim} bold={hovered}>
              ↑↓ 选择 · Enter 确认 · Esc 关闭
            </Text>
          )}
        </ClickableBox>
      </Box>

      {loading ? (
        <Spinner label="正在从当前接口自动探测可用模型…" />
      ) : manualMode ? (
        <Box borderStyle="round" borderColor={THEME.borderFocus} paddingX={1} gap={1}>
          <Text color={THEME.accent}>模型名 {GLYPHS.prompt}</Text>
          <TextInput
            defaultValue={currentModel}
            onSubmit={(val) => {
              const next = val.trim();
              if (next) onSelectModel(next);
            }}
          />
        </Box>
      ) : (
        <Select
          visibleOptionCount={8}
          defaultValue={currentModel}
          options={options}
          onChange={(val) => {
            if (val === MANUAL_OPTION) {
              setManualMode(true);
              return;
            }
            const picked = models.find((m) => m.id === val);
            onSelectModel(val, picked?.contextTokens);
          }}
        />
      )}
    </Box>
  );
}
