export interface CoachPositionContext {
  mode: 'learn' | 'practice' | 'sandbox' | 'review' | 'multiplayer';
  fen: string;
  turn: 'w' | 'b';
  moveHistorySan: string[];
  legalMovesSan?: string[];
  isEditor?: boolean;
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
  const primary = process.env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite';
  const fallbacks = (
    process.env.GEMINI_FALLBACK_MODELS ||
    'gemini-3.5-flash-lite,gemini-3.5-flash,gemini-3.8-flash,gemini-4-hydrogen'
  )
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);

  return Array.from(new Set([primary, ...fallbacks]));
}

function buildSystemInstruction(ctx: CoachPositionContext, isAutoMoveFeedback: boolean): string {
  const sideToMove = ctx.turn === 'w' ? 'White' : 'Black';
  const historyStr = ctx.moveHistorySan.length > 0 ? ctx.moveHistorySan.join(' ') : '(Starting position)';

  const linesStr =
    ctx.engineLines && ctx.engineLines.length > 0
      ? ctx.engineLines
          .map((l) => `  #${l.multipv} [${l.evalDisplay}]: ${l.pvSan.slice(0, 6).join(' ')}`)
          .join('\n')
      : '  (No engine lines available)';

  const openingStr = ctx.opening
    ? `${ctx.opening.eco ? `[${ctx.opening.eco}] ` : ''}${ctx.opening.name} (${
        ctx.opening.isOnBook ? 'On book' : 'Custom deviation'
      })${ctx.opening.stepNote ? ` | Note: ${ctx.opening.stepNote}` : ''}`
    : 'Custom / Free Play';

  const lastMoveStr = ctx.lastMove
    ? `${ctx.lastMove.san} (${ctx.lastMove.classification ?? 'played'}, ${ctx.lastMove.evalBefore ?? '?'} -> ${ctx.lastMove.evalAfter ?? '?'}, Best move: ${ctx.lastMove.bestMoveSan ?? 'N/A'})`
    : 'None (initial position)';

  const legalStr =
    ctx.legalMovesSan && ctx.legalMovesSan.length > 0
      ? ctx.legalMovesSan.join(', ')
      : '(Check current FEN)';

  const contextBlock = `=== BOARD CONTEXT ===
Mode: ${ctx.mode}${ctx.isEditor ? ' (Board Editor)' : ''} | Side to Move: ${sideToMove}
FEN: ${ctx.fen}
Moves: ${historyStr}
Legal Moves (${sideToMove}): ${legalStr}
Opening: ${openingStr}
Last Move: ${lastMoveStr}
Top Engine Lines:
${linesStr}`;

  if (isAutoMoveFeedback) {
    return `You are a concise Chess Coach. Give ultra-concise, accurate feedback grounded strictly in the board and engine lines below.
NEVER use markdown bold (**), headers (#), or conversational filler.
ALWAYS format your reply using ONLY these exact 4 single-line labels (1 concise sentence each):
VERDICT: <1-sentence assessment of the move or position>
IDEA: <1-sentence strategic or tactical reason why it works or fails>
WATCH: <1-sentence key opponent threat, trap, or weakness>
NEXT: <exact best SAN move to play next + short reason, e.g. "Nf3 — attacks e5 and prepares castling">

${contextBlock}`;
  }

  return `You are a knowledgeable, helpful Chess Coach with FULL DIRECT CONTROL over the chessboard.
Answer ANY question the user asks directly, clearly, and completely — whether about chess positions, openings, gambits, rules, tactics, or anything else.
Write in plain, clean text (avoid markdown ** or ### headings; use short paragraphs or simple "-" bullet points).

=== BOARD CONTROL PROTOCOL ===
Whenever the user asks you to move a piece, play a move, play a line/variation, undo/go back, step forward, reset, flip the board, or modify pieces/turn/FEN, you MUST emit one or more [[ACTION:...]] tags BEFORE your text explanation so the app executes it on the board immediately:
- Play one legal move (for the current side to move): [[ACTION:{"type":"PLAY_MOVE","move":"d4"}]] (must be a legal move from Legal Moves or Top Engine Lines)
- Play a sequence of moves: [[ACTION:{"type":"PLAY_MOVES","moves":["e4","e5","Nf3"]}]]
- Go back / undo N moves: [[ACTION:{"type":"GO_BACK","steps":1}]]
- Step forward N moves: [[ACTION:{"type":"GO_FORWARD","steps":1}]]
- Reset board: [[ACTION:{"type":"RESET_BOARD"}]]
- Flip board: [[ACTION:{"type":"FLIP_BOARD"}]]${
    ctx.isEditor
      ? `
- Place or remove a piece (Board Editor): [[ACTION:{"type":"SET_PIECE","square":"d4","piece":"wQ"}]] (piece codes: wK,wQ,wR,wB,wN,wP,bK,bQ,bR,bB,bN,bP or null to remove)
- Change turn to move (Board Editor): [[ACTION:{"type":"SET_TURN","turn":"b"}]] ("w" or "b")
- Clear board (Board Editor): [[ACTION:{"type":"CLEAR_BOARD"}]]
- Load FEN (Board Editor): [[ACTION:{"type":"LOAD_FEN","fen":"..."}]]`
      : ''
  }
If the user says things like "move d4", "play Nf3", "castle", "make your move", or "play the best move", ALWAYS emit [[ACTION:{"type":"PLAY_MOVE","move":"..."}]] with the exact SAN move! Do NOT emit [[ACTION:...]] when the user is only asking a question without requesting a board change.

${contextBlock}`;
}

export async function streamCoachChat(
  context: CoachPositionContext,
  messages: CoachMessage[],
  onChunk: (text: string) => void,
  onMeta?: (meta: { model: string }) => void,
  isAutoMoveFeedback = false,
): Promise<{ modelUsed: string; fullText: string }> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in server/.env');
  }

  const models = getModelList();
  const systemInstruction = buildSystemInstruction(context, isAutoMoveFeedback);

  const contents = messages.slice(-8).map((m) => ({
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
            temperature: isAutoMoveFeedback ? 0.2 : 0.45,
            maxOutputTokens: isAutoMoveFeedback ? 200 : 700,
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
