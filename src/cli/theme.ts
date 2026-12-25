import { defaultTheme, extendTheme } from '@inkjs/ui';
import cliTruncate from 'cli-truncate';
import figures from 'figures';
import prettyMilliseconds from 'pretty-ms';

export const THEME = {
  accent: '#E5A96C', // Warm editorial amber
  accentSoft: '#F3CFA4',
  text: '#F1F5F9', // Slate 100
  textMuted: '#94A3B8', // Slate 400
  textDim: '#64748B', // Slate 500
  border: '#334155', // Slate 700
  borderFocus: '#E5A96C',
  surfaceDim: '#475569',
  success: '#34D399', // Emerald 400
  sage: '#6EE7B7', // Calm emerald
  warning: '#FBBF24', // Amber 400
  error: '#F87171', // Rose 400
  coral: '#FCA5A5', // Soft rose
  info: '#38BDF8', // Sky 400
  sky: '#7DD3FC', // Light sky
} as const;

export const GLYPHS = {
  brand: figures.lozenge,
  thought: figures.lozengeOutline,
  prompt: figures.pointerSmall,
  userRail: '┃',
  rail: figures.lineVertical,
  ok: figures.tick,
  fail: figures.cross,
  deepseek: '⚡',
  web: '🌐',
  dotOn: figures.bullet,
  dotOff: figures.circle,
  unread: figures.dot ?? '•',
  cursor: figures.pointer,
  caret: '▍',
} as const;

export const editorialInkTheme = extendTheme(defaultTheme, {
  components: {
    Spinner: {
      styles: {
        frame: () => ({ color: THEME.accent }),
        label: () => ({ color: THEME.textMuted }),
      },
    },
    ProgressBar: {
      styles: {
        completed: () => ({ color: THEME.accent }),
        remaining: () => ({ color: THEME.border }),
      },
    },
    Select: {
      styles: {
        focusIndicator: () => ({ color: THEME.accent }),
        selectedIndicator: () => ({ color: THEME.sage }),
        label: ({ isFocused, isSelected }) => ({
          color: isFocused ? THEME.text : isSelected ? THEME.accentSoft : THEME.textMuted,
          bold: isFocused,
        }),
      },
    },
  },
});

export const LOOP_STAGE_LABELS = [
  { id: 'input', label: '1.接收输入' },
  { id: 'decide', label: '2.模型决策' },
  { id: 'tools', label: '3.工具执行' },
  { id: 'converge', label: '4.收敛回答' },
] as const;

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms';
  return prettyMilliseconds(Math.round(ms), { compact: true });
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1_000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatRelativeAge(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  return prettyMilliseconds(Math.max(1000, Date.now() - ts), { compact: true });
}

export function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function truncateText(text: string, maxChars: number): string {
  return cliTruncate(text.replace(/\s+/g, ' ').trim(), Math.max(2, maxChars));
}
