export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

export const DEFAULT_GEMINI_PRIMARY_MODEL = 'gemini-helium';
export const DEFAULT_GEMINI_FALLBACK_MODELS =
  'gemini-helium,gemini-4-hydrogen,gemini-3.8-flash,gemini-3.5-flash';

const VALID_THINKING_LEVELS: ReadonlySet<ThinkingLevel> = new Set([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
]);

const RETRYABLE_HTTP_STATUSES = new Set([404, 429, 500, 503]);

export interface GeminiInlineDataPart {
  inlineData: {
    mimeType: string;
    data: string;
  };
}

export interface GeminiTextPart {
  text: string;
}

export type GeminiContentPart = GeminiTextPart | GeminiInlineDataPart;

export interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiContentPart[];
}

export interface GeminiResponsePart {
  text?: unknown;
  thought?: unknown;
  [key: string]: unknown;
}

export interface GeminiGenerateJsonOptions<T> {
  systemInstruction?: string;
  contents: GeminiContent[];
  thinkingLevel?: ThinkingLevel;
  maxOutputTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  models?: string[];
  validate?: (parsed: unknown) => T;
}

export interface GeminiGenerateJsonResult<T> {
  data: T;
  modelUsed: string;
  thinkingLevel: ThinkingLevel;
  rawText: string;
}

export function getGeminiModelList(): string[] {
  const primary = process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_PRIMARY_MODEL;
  const fallbackRaw =
    process.env.GEMINI_FALLBACK_MODELS?.trim() || DEFAULT_GEMINI_FALLBACK_MODELS;
  const fallbacks = fallbackRaw
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);

  return Array.from(new Set([primary, ...fallbacks]));
}

export function parseThinkingLevel(value?: string | null): ThinkingLevel | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase() as ThinkingLevel;
  return VALID_THINKING_LEVELS.has(normalized) ? normalized : undefined;
}

export function resolveThinkingLevel(taskDefault: ThinkingLevel): ThinkingLevel {
  return parseThinkingLevel(process.env.GEMINI_THINKING_LEVEL) ?? taskDefault;
}

/**
 * Gemini Helium and Gemini 4 / 3.8 models use thinkingConfig.thinkingLevel
 * instead of the legacy thinkingBudget parameter.
 */
export function supportsThinkingLevel(model: string): boolean {
  const m = model.toLowerCase();
  return (
    m.includes('gemini-helium') ||
    m.startsWith('gemini-4') ||
    m.startsWith('gemini-3.8') ||
    m.startsWith('gemini-3-pro') ||
    m.startsWith('gemini-3-flash')
  );
}

/**
 * Only Gemini Helium accepts `minimal` thinkingLevel among Gemini 4+ models;
 * other thinking models reject `minimal` with HTTP 400 INVALID_ARGUMENT.
 */
export function normalizeThinkingLevelForModel(
  model: string,
  level: ThinkingLevel,
): ThinkingLevel {
  const m = model.toLowerCase();
  if (m.includes('gemini-helium')) {
    return level;
  }
  if (level === 'minimal') {
    return 'low';
  }
  if (level === 'xhigh' && !m.startsWith('gemini-4-hydrogen') && !m.startsWith('gemini-4-neon')) {
    return 'high';
  }
  return level;
}

/**
 * Gemini Helium (and Gemini 4 sampling defaults) reject or ignore custom
 * temperature/topP/topK values on strict endpoints, so omit them on those models.
 */
export function allowsCustomTemperature(model: string): boolean {
  const m = model.toLowerCase();
  return !m.includes('gemini-helium') && !m.startsWith('gemini-4');
}

export function buildGenerationConfigForModel(
  model: string,
  opts: {
    thinkingLevel?: ThinkingLevel;
    maxOutputTokens: number;
    responseMimeType?: string;
    temperature?: number;
    includeThinking?: boolean;
  },
): Record<string, unknown> {
  const config: Record<string, unknown> = {
    maxOutputTokens: opts.maxOutputTokens,
  };

  if (opts.responseMimeType) {
    config.responseMimeType = opts.responseMimeType;
  }

  if (typeof opts.temperature === 'number' && allowsCustomTemperature(model)) {
    config.temperature = opts.temperature;
  }

  if (opts.includeThinking !== false && opts.thinkingLevel && supportsThinkingLevel(model)) {
    config.thinkingConfig = {
      thinkingLevel: normalizeThinkingLevelForModel(model, opts.thinkingLevel),
    };
  }

  return config;
}

export function isThinkingConfigRejection(status: number, errBody: string): boolean {
  if (status !== 400) return false;
  const lower = errBody.toLowerCase();
  return (
    lower.includes('thinkingconfig') ||
    lower.includes('thinkinglevel') ||
    lower.includes('thinking_level') ||
    lower.includes('thinking_config') ||
    lower.includes('minimal')
  );
}

/**
 * Extract only visible output text from Gemini candidate parts, skipping any
 * internal reasoning parts marked `thought: true`.
 */
export function extractVisibleTextFromParts(parts: unknown): string {
  if (!Array.isArray(parts)) return '';
  let text = '';
  for (const rawPart of parts) {
    const part = rawPart as GeminiResponsePart | null | undefined;
    if (!part || part.thought === true) continue;
    if (typeof part.text === 'string' && part.text.length > 0) {
      text += part.text;
    }
  }
  return text;
}

export function extractJsonFromText<T>(rawText: string): T {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('Gemini returned empty JSON output');
  }

  try {
    return JSON.parse(trimmed) as T;
  } catch {
    // Strip optional markdown code fences
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced?.[1]) {
      return JSON.parse(fenced[1].trim()) as T;
    }
    // Locate outermost JSON object or array
    const firstObj = trimmed.indexOf('{');
    const lastObj = trimmed.lastIndexOf('}');
    if (firstObj !== -1 && lastObj > firstObj) {
      return JSON.parse(trimmed.slice(firstObj, lastObj + 1)) as T;
    }
    const firstArr = trimmed.indexOf('[');
    const lastArr = trimmed.lastIndexOf(']');
    if (firstArr !== -1 && lastArr > firstArr) {
      return JSON.parse(trimmed.slice(firstArr, lastArr + 1)) as T;
    }
    throw new Error(`Failed to parse JSON from Gemini response: ${trimmed.slice(0, 180)}`);
  }
}

export async function generateGeminiJson<T = unknown>(
  options: GeminiGenerateJsonOptions<T>,
): Promise<GeminiGenerateJsonResult<T>> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in server/.env');
  }

  const models = options.models?.length ? options.models : getGeminiModelList();
  const thinkingLevel = resolveThinkingLevel(options.thinkingLevel ?? 'medium');
  const maxOutputTokens = options.maxOutputTokens ?? 4096;
  const timeoutMs = options.timeoutMs ?? 60_000;

  let lastError = 'No Gemini models succeeded';

  for (const model of models) {
    const attemptModes: boolean[] = supportsThinkingLevel(model) ? [true, false] : [false];

    for (const includeThinking of attemptModes) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
          model,
        )}:generateContent`;

        const payload: Record<string, unknown> = {
          contents: options.contents,
          generationConfig: buildGenerationConfigForModel(model, {
            thinkingLevel,
            maxOutputTokens,
            responseMimeType: 'application/json',
            temperature: options.temperature,
            includeThinking,
          }),
        };

        if (options.systemInstruction) {
          payload.systemInstruction = {
            parts: [{ text: options.systemInstruction }],
          };
        }

        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });

        if (!response.ok) {
          const errBody = await response.text().catch(() => '');
          lastError = `${model} returned ${response.status}: ${errBody.slice(0, 260)}`;

          // If this model rejects thinkingConfig on attempt 1, retry the same model without it
          if (includeThinking && isThinkingConfigRejection(response.status, errBody)) {
            continue;
          }

          if (RETRYABLE_HTTP_STATUSES.has(response.status)) {
            break;
          }

          throw new Error(lastError);
        }

        const parsedBody = (await response.json()) as {
          candidates?: Array<{
            content?: { parts?: unknown };
            finishReason?: string;
          }>;
        };

        const parts = parsedBody?.candidates?.[0]?.content?.parts;
        const rawText = extractVisibleTextFromParts(parts);
        if (!rawText) {
          const finishReason = parsedBody?.candidates?.[0]?.finishReason;
          lastError = `${model} returned empty visible text${finishReason ? ` (finishReason=${finishReason})` : ''}`;
          break;
        }

        const rawJson = extractJsonFromText<unknown>(rawText);
        const data = options.validate ? options.validate(rawJson) : (rawJson as T);

        return {
          data,
          modelUsed: model,
          thinkingLevel: includeThinking
            ? normalizeThinkingLevelForModel(model, thinkingLevel)
            : thinkingLevel,
          rawText,
        };
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          lastError = `${model} timed out after ${Math.round(timeoutMs / 1000)}s`;
          break;
        }
        const msg = err instanceof Error ? err.message : String(err);
        lastError = msg;
        if (msg.includes('returned 400:') && !isThinkingConfigRejection(400, msg)) {
          throw new Error(lastError);
        }
        break;
      } finally {
        clearTimeout(timer);
      }
    }
  }

  throw new Error(`All Gemini models failed. Last error: ${lastError}`);
}
