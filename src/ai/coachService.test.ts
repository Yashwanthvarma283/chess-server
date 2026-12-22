import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getModelList,
  parseSseLines,
  resolveCoachMaxOutputTokens,
  resolveCoachThinkingLevel,
  streamCoachChat,
  type CoachPositionContext,
} from './coachService.js';
import { buildGenerationConfigForModel, extractVisibleTextFromParts } from './geminiClient.js';

const BASE_CONTEXT: CoachPositionContext = {
  mode: 'practice',
  fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
  turn: 'b',
  userColor: 'w',
  moveHistorySan: ['e4'],
};

const REVIEW_CONTEXT: CoachPositionContext = {
  ...BASE_CONTEXT,
  mode: 'review',
  gameReview: {
    whiteAccuracy: 82,
    blackAccuracy: 71,
    summary: { white: { best: 12 }, black: { blunder: 2 } },
    keyMoments: [],
  },
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('coachService gemini-helium configuration', () => {
  it('defaults primary model to gemini-helium with expected fallback order', () => {
    vi.stubEnv('GEMINI_MODEL', '');
    vi.stubEnv('GEMINI_FALLBACK_MODELS', '');
    expect(getModelList()).toEqual([
      'gemini-helium',
      'gemini-4-hydrogen',
      'gemini-3.8-flash',
      'gemini-3.5-flash',
    ]);
  });

  it('respects GEMINI_MODEL and GEMINI_FALLBACK_MODELS overrides without duplicates', () => {
    vi.stubEnv('GEMINI_MODEL', 'gemini-4-hydrogen');
    vi.stubEnv('GEMINI_FALLBACK_MODELS', 'gemini-helium,gemini-4-hydrogen,gemini-3.5-flash');
    expect(getModelList()).toEqual([
      'gemini-4-hydrogen',
      'gemini-helium',
      'gemini-3.5-flash',
    ]);
  });

  it('selects adaptive thinking levels per task and respects GEMINI_THINKING_LEVEL override', () => {
    vi.stubEnv('GEMINI_THINKING_LEVEL', '');
    expect(resolveCoachThinkingLevel(BASE_CONTEXT, true)).toBe('minimal');
    expect(resolveCoachThinkingLevel(BASE_CONTEXT, false)).toBe('medium');
    expect(resolveCoachThinkingLevel(REVIEW_CONTEXT, false)).toBe('high');
    // Game review always wins even if auto-triggered silently
    expect(resolveCoachThinkingLevel(REVIEW_CONTEXT, true)).toBe('high');

    vi.stubEnv('GEMINI_THINKING_LEVEL', 'xhigh');
    expect(resolveCoachThinkingLevel(BASE_CONTEXT, true)).toBe('xhigh');
    expect(resolveCoachThinkingLevel(BASE_CONTEXT, false)).toBe('xhigh');
  });

  it('sizes maxOutputTokens generously so thinking tokens do not truncate responses', () => {
    expect(resolveCoachMaxOutputTokens(BASE_CONTEXT, true)).toBeGreaterThanOrEqual(600);
    expect(resolveCoachMaxOutputTokens(BASE_CONTEXT, false)).toBeGreaterThanOrEqual(2048);
    expect(resolveCoachMaxOutputTokens(REVIEW_CONTEXT, false)).toBeGreaterThanOrEqual(4096);
  });

  it('omits custom temperature on gemini-helium and promotes minimal -> low on non-Helium models', () => {
    const heliumCfg = buildGenerationConfigForModel('gemini-helium', {
      thinkingLevel: 'minimal',
      maxOutputTokens: 800,
      temperature: 0.2,
    });
    expect(heliumCfg).toEqual({
      maxOutputTokens: 800,
      thinkingConfig: { thinkingLevel: 'minimal' },
    });

    const hydrogenCfg = buildGenerationConfigForModel('gemini-4-hydrogen', {
      thinkingLevel: 'minimal',
      maxOutputTokens: 800,
      temperature: 0.2,
    });
    expect(hydrogenCfg).toEqual({
      maxOutputTokens: 800,
      thinkingConfig: { thinkingLevel: 'low' },
    });

    const legacyCfg = buildGenerationConfigForModel('gemini-3.5-flash', {
      thinkingLevel: 'medium',
      maxOutputTokens: 2048,
      temperature: 0.45,
    });
    expect(legacyCfg).toEqual({
      maxOutputTokens: 2048,
      temperature: 0.45,
    });
  });

  it('skips thought: true parts in extractVisibleTextFromParts and parseSseLines', () => {
    const parts = [
      { text: 'internal reasoning step', thought: true },
      { text: 'VERDICT: Strong central control.\n' },
      { text: 'more private thought', thought: true },
      { text: 'IDEA: Claims e4 and opens bishop diagonals.' },
    ];
    expect(extractVisibleTextFromParts(parts)).toBe(
      'VERDICT: Strong central control.\nIDEA: Claims e4 and opens bishop diagonals.',
    );

    const chunks: string[] = [];
    const lines = [
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: 'SECRET THOUGHT' }] } }] })}`,
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: 'hidden' }, { text: '[[ACTION:{"type":"SHOW_CONTROL_LINES"}]]' }] } }] })}`,
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Plain reply.' }] } }] })}`,
      'data: [DONE]',
    ];
    const emitted = parseSseLines(lines, (t) => chunks.push(t));
    expect(emitted).toBe('[[ACTION:{"type":"SHOW_CONTROL_LINES"}]]Plain reply.');
    expect(chunks.join('')).not.toContain('SECRET THOUGHT');
    expect(chunks.join('')).not.toContain('hidden');
  });

  it('retries same model without thinkingConfig if rejected with HTTP 400 and filters SSE thought tokens', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'test-key');
    vi.stubEnv('GEMINI_MODEL', 'gemini-helium');
    vi.stubEnv('GEMINI_FALLBACK_MODELS', 'gemini-helium,gemini-3.5-flash');

    const sentBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      sentBodies.push(body);

      if (sentBodies.length === 1) {
        return new Response('Unknown name "thinkingConfig"', { status: 400 });
      }

      const encoder = new TextEncoder();
      const ssePayload = [
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: 'Let me think...' }] } }] })}\n\n`,
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'VERDICT: Solid move.' }] } }] })}\n\n`,
      ].join('');
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(ssePayload));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const emitted: string[] = [];
    const result = await streamCoachChat(
      BASE_CONTEXT,
      [{ role: 'user', content: 'Older' }, { role: 'user', content: 'Evaluate e4' }],
      (chunk) => emitted.push(chunk),
      undefined,
      true,
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((sentBodies[0].generationConfig as Record<string, unknown>).thinkingConfig).toEqual({
      thinkingLevel: 'minimal',
    });
    expect((sentBodies[1].generationConfig as Record<string, unknown>).thinkingConfig).toBeUndefined();
    // Auto move feedback sends only the latest user turn to avoid minimal thought-signature errors
    expect((sentBodies[0].contents as unknown[]).length).toBe(1);
    expect(result.fullText).toBe('VERDICT: Solid move.');
    expect(result.modelUsed).toBe('gemini-helium');
    expect(emitted.join('')).not.toContain('Let me think');
  });
});
