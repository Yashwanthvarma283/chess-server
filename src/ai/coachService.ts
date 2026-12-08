export interface CoachPositionContext {
  mode: 'learn' | 'practice' | 'sandbox' | 'review' | 'multiplayer';
  fen: string;
  turn: 'w' | 'b';
  moveHistorySan: string[];
  opening?: {
    eco: string;
    name: string;
    category?: string;
    description?: string;
    stepNote?: string;
    isOnBook?: boolean;
  };
  lastMove?: {
    san: string;
    classification?: string;
    evalBefore?: string;
    evalAfter?: string;
    winPercentLoss?: number;
    bestMoveSan?: string;
  };
  engineLines?: Array<{
    multipv: number;
    evalDisplay: string;
    pvSan: string[];
  }>;
}

export interface CoachMessage {
  role: 'user' | 'assistant';
  content: string;
}

function getModelList(): string[] {
  const primary = process.env.GEMINI_MODEL?.trim() || 'gemini-4-hydrogen';
  const fallbacks = (
    process.env.GEMINI_FALLBACK_MODELS ||
    'gemini-4-hydrogen,gemini-3.8-flash,gemini-3.7-flash,gemini-3.5-flash,gemini-3.5-flash-lite'
  )
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);

  return Array.from(new Set([primary, ...fallbacks]));
}

function buildSystemInstruction(ctx: CoachPositionContext): string {
  const sideToMove = ctx.turn === 'w' ? 'White' : 'Black';
  const historyStr = ctx.moveHistorySan.length > 0 ? ctx.moveHistorySan.join(' ') : '(Starting position)';

  const linesStr =
    ctx.engineLines && ctx.engineLines.length > 0
      ? ctx.engineLines
          .map((l) => `  #${l.multipv} [${l.evalDisplay}]: ${l.pvSan.slice(0, 7).join(' ')}`)
          .join('\n')
      : '  (No engine lines available)';

  const openingSection = ctx.opening
    ? `Opening/Gambit: ${ctx.opening.eco ? `[${ctx.opening.eco}] ` : ''}${ctx.opening.name}
Theory Status: ${ctx.opening.isOnBook ? 'On book line' : 'Deviated into custom variation'}
${ctx.opening.description ? `Opening Overview: ${ctx.opening.description}` : ''}
${ctx.opening.stepNote ? `Current Lesson Note: ${ctx.opening.stepNote}` : ''}`
    : 'Opening/Gambit: Custom / Unclassified';

  const lastMoveSection = ctx.lastMove
    ? `Last Move Played: ${ctx.lastMove.san}
Classification: ${ctx.lastMove.classification ?? 'unknown'}
Eval Before -> After (White perspective): ${ctx.lastMove.evalBefore ?? '?'} -> ${ctx.lastMove.evalAfter ?? '?'}
Win% Loss: ${ctx.lastMove.winPercentLoss !== undefined ? `${ctx.lastMove.winPercentLoss.toFixed(1)}%` : 'N/A'}
Stockfish Best Move in Prior Position: ${ctx.lastMove.bestMoveSan ?? 'N/A'}`
    : 'Last Move Played: None (initial position)';

  return `You are an elite, friendly Chess Grandmaster Coach sitting beside the student's board.
You MUST ground every explanation strictly in the Stockfish engine data and board state below.
NEVER invent illegal moves or contradict Stockfish's evaluation. When suggesting moves, cite exact SAN moves from the Stockfish lines or legal board ideas.

=== CURRENT BOARD CONTEXT ===
Mode: ${ctx.mode}
Side to Move: ${sideToMove}
FEN: ${ctx.fen}
Move History: ${historyStr}

${openingSection}

${lastMoveSection}

Stockfish Top Lines for Current Position (White-perspective eval):
${linesStr}

=== COACHING GUIDELINES ===
- Keep answers concise, clear, and actionable (typically 2-4 short paragraphs or bullet points).
- Explain *why* a move works or fails: center control, piece development, king safety, pawn structure, tempo, or concrete tactical motifs (pins, forks, skewers, overloaded defenders, gambit compensation).
- If the student made an inaccuracy/mistake/blunder, kindly explain the flaw and walk through why Stockfish's best move (${ctx.lastMove?.bestMoveSan ?? 'top line'}) is stronger.
- If the student is studying a gambit or opening step, highlight the core strategic idea and any immediate traps to watch out for.
- Write move notation cleanly (e.g., \`4.Bxf7+\`, \`Nf3\`, \`...Bb4+\`) so it stands out clearly.`;
}

export async function streamCoachChat(
  context: CoachPositionContext,
  messages: CoachMessage[],
  onChunk: (text: string) => void,
  onMeta?: (meta: { model: string }) => void,
): Promise<{ modelUsed: string; fullText: string }> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in server/.env');
  }

  const models = getModelList();
  const systemInstruction = buildSystemInstruction(context);

  const contents = messages.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));

  let lastError = 'No Gemini models succeeded';

  for (const model of models) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: systemInstruction }],
          },
          contents,
          generationConfig: {
            temperature: 0.45,
            maxOutputTokens: 900,
          },
        }),
      });

      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        lastError = `${model} returned ${response.status}: ${errBody.slice(0, 220)}`;
        // Retry with fallback model on overload, rate-limit, or deprecated/missing model
        if ([404, 429, 500, 503].includes(response.status)) {
          continue;
        }
        throw new Error(lastError);
      }

      if (!response.body) {
        lastError = `${model} returned empty response body`;
        continue;
      }

      onMeta?.({ model });
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = '';
      let fullText = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });

        const lines = sseBuffer.split(/\r?\n/);
        sseBuffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;

          try {
            const parsed = JSON.parse(payload);
            const parts = parsed?.candidates?.[0]?.content?.parts;
            if (Array.isArray(parts)) {
              for (const part of parts) {
                if (typeof part?.text === 'string' && part.text.length > 0) {
                  fullText += part.text;
                  onChunk(part.text);
                }
              }
            }
          } catch {
            // Ignore partial JSON frames
          }
        }
      }

      if (!fullText) {
        lastError = `${model} streamed empty text`;
        continue;
      }

      return { modelUsed: model, fullText };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  throw new Error(`All Gemini models failed. Last error: ${lastError}`);
}
