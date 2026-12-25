import { z } from 'zod';
import { ToolError } from './errors.js';
import type { ToolDefinition } from './types.js';

export interface WeatherToolConfig {
  fetchImpl?: typeof fetch;
}

interface GeoResult {
  name: string;
  country?: string;
  admin1?: string;
  latitude: number;
  longitude: number;
}

interface OpenMeteoGeocodingResponse {
  results?: GeoResult[];
}

interface OpenMeteoForecastResponse {
  current?: {
    temperature_2m?: number;
    weather_code?: number;
    relative_humidity_2m?: number;
    wind_speed_10m?: number;
  };
  daily?: {
    time?: string[];
    weather_code?: number[];
    temperature_2m_max?: number[];
    temperature_2m_min?: number[];
    precipitation_probability_max?: number[];
  };
}

function wmoCodeToCondition(code: number | undefined): string {
  if (code === undefined) return '未知';
  if (code === 0) return '晴';
  if (code === 1 || code === 2) return '晴间多云';
  if (code === 3) return '阴';
  if (code === 45 || code === 48) return '雾';
  if (code >= 51 && code <= 57) return '毛毛雨';
  if (code === 61) return '小雨';
  if (code === 63) return '中雨';
  if (code === 65) return '大雨';
  if (code === 66 || code === 67) return '冻雨';
  if (code >= 71 && code <= 77) return '降雪';
  if (code >= 80 && code <= 82) return '阵雨';
  if (code >= 85 && code <= 86) return '阵雪';
  if (code >= 95 && code <= 99) return '雷阵雨';
  return '多云';
}

function buildAdvice(rainChancePct: number, tempMinC: number, tempMaxC: number): string {
  const tips: string[] = [];
  if (rainChancePct >= 70) {
    tips.push('降雨概率较高，出门必带雨具。');
  } else if (rainChancePct >= 40) {
    tips.push('有降雨可能，建议随身备折叠伞。');
  }
  const spread = tempMaxC - tempMinC;
  if (spread >= 10) {
    tips.push('昼夜温差较大，注意增减衣物。');
  }
  if (tempMaxC >= 32) {
    tips.push('午间炎热，注意防晒补水。');
  } else if (tempMinC <= 5) {
    tips.push('气温偏低，注意保暖。');
  }
  if (tips.length === 0) {
    tips.push('天气总体适宜出行。');
  }
  return tips.join('');
}

function isTransientStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

async function fetchJsonOrThrow<T>(
  url: string,
  serviceLabel: string,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): Promise<T> {
  let resp: Response;
  try {
    resp = await fetchFn(url, { signal });
  } catch (err) {
    if (signal.aborted) throw err;
    throw new ToolError(
      'UPSTREAM_TRANSIENT',
      `${serviceLabel} network error: ${err instanceof Error ? err.message : String(err)}`,
      { retryable: true, hint: 'Temporary network issue; retry once.' },
    );
  }

  if (!resp.ok) {
    if (isTransientStatus(resp.status)) {
      throw new ToolError(
        'UPSTREAM_TRANSIENT',
        `${serviceLabel} HTTP ${resp.status}`,
        { retryable: true, hint: 'Upstream weather service is temporarily unavailable.' },
      );
    }
    throw new ToolError('TOOL_EXECUTION_ERROR', `${serviceLabel} HTTP ${resp.status}`, {
      retryable: false,
    });
  }

  return (await resp.json()) as T;
}

async function geocodeCity(
  city: string,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): Promise<GeoResult | undefined> {
  const trimmed = city.trim();
  const candidates: Array<{ name: string; language: 'zh' | 'en' }> = [
    { name: trimmed, language: 'zh' },
  ];
  if (trimmed.endsWith('市') && trimmed.length > 1) {
    candidates.push({ name: trimmed.slice(0, -1), language: 'zh' });
  }
  candidates.push({ name: trimmed, language: 'en' });
  if (trimmed.endsWith('市') && trimmed.length > 1) {
    candidates.push({ name: trimmed.slice(0, -1), language: 'en' });
  }

  for (const candidate of candidates) {
    const url =
      `https://geocoding-api.open-meteo.com/v1/search` +
      `?name=${encodeURIComponent(candidate.name)}&count=1&language=${candidate.language}&format=json`;
    const json = await fetchJsonOrThrow<OpenMeteoGeocodingResponse>(
      url,
      'Open-Meteo geocoding',
      fetchFn,
      signal,
    );
    const hit = json.results?.[0];
    if (hit) return hit;
  }

  return undefined;
}

export const weatherInputSchema = z.object({
  city: z.string().trim().min(1).max(64).describe('City name in Chinese or English, e.g. "广州" or "Tokyo".'),
  day: z
    .enum(['today', 'tomorrow'])
    .default('today')
    .describe('Forecast day: "today" (default) or "tomorrow".'),
});

export function createWeatherTool(config?: WeatherToolConfig): ToolDefinition<typeof weatherInputSchema> {
  const fetchFn = config?.fetchImpl ?? globalThis.fetch;

  return {
    name: 'weather',
    description:
      'Fetches live weather forecast (condition, temperature range, precipitation probability, current temperature, and concise advice) for any city worldwide via Open-Meteo.',
    inputSchema: weatherInputSchema,
    sideEffect: 'read',
    idempotency: 'natural',
    idempotent: true,
    timeoutMs: 10_000,
    maxOutputChars: 800,
    maxAutoRetries: 1,
    async execute(input, ctx) {
      const location = await geocodeCity(input.city, fetchFn, ctx.signal);
      if (!location) {
        throw new ToolError(
          'NOT_FOUND',
          `CITY_NOT_FOUND: Could not find city "${input.city}".`,
          { retryable: true, hint: 'Try a standard city name in Chinese or English without district suffixes.' },
        );
      }

      const forecastUrl =
        `https://api.open-meteo.com/v1/forecast` +
        `?latitude=${encodeURIComponent(String(location.latitude))}` +
        `&longitude=${encodeURIComponent(String(location.longitude))}` +
        `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max` +
        `&current=temperature_2m,weather_code,relative_humidity_2m,wind_speed_10m` +
        `&timezone=auto&forecast_days=2`;

      const forecast = await fetchJsonOrThrow<OpenMeteoForecastResponse>(
        forecastUrl,
        'Open-Meteo forecast',
        fetchFn,
        ctx.signal,
      );
      const idx = input.day === 'today' ? 0 : 1;
      const daily = forecast.daily;
      const tempMinC = Math.round(daily?.temperature_2m_min?.[idx] ?? 0);
      const tempMaxC = Math.round(daily?.temperature_2m_max?.[idx] ?? 0);
      const rainChancePct = Math.round(daily?.precipitation_probability_max?.[idx] ?? 0);
      const condition = wmoCodeToCondition(daily?.weather_code?.[idx]);
      const currentTempC =
        forecast.current?.temperature_2m !== undefined ? Math.round(forecast.current.temperature_2m) : undefined;
      const advice = buildAdvice(rainChancePct, tempMinC, tempMaxC);

      const city = location.name;
      const country = location.country ?? '';
      const dayLabel = input.day === 'today' ? '今天' : '明天';

      const data = {
        city,
        country,
        day: input.day,
        condition,
        tempMinC,
        tempMaxC,
        ...(currentTempC !== undefined ? { currentTempC } : {}),
        rainChancePct,
        advice,
      };

      const locationLabel = country ? `${city}（${country}）` : city;
      const currentPart = currentTempC !== undefined && input.day === 'today' ? `，当前 ${currentTempC}°C` : '';
      const text = `${locationLabel}${dayLabel}：${condition}，${tempMinC}~${tempMaxC}°C${currentPart}，降雨概率 ${rainChancePct}%。${advice}`;
      return { data, text };
    },
  };
}

export const weatherTool = createWeatherTool();
