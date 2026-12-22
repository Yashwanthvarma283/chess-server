import { Chess } from 'chess.js';
import { generateGeminiJson } from './geminiClient.js';

export interface DrillHintInput {
  fen: string;
  userColor: 'w' | 'b';
  playedSan: string;
  bestMoveSan: string;
  pvSan?: string[];
  hintLevel: 1 | 2 | 3;
}

export interface DrillHintResult {
  hint: string;
  focusSquare?: string;
  modelUsed: string;
}

const VALID_SQUARE_RE = /^[a-h][1-8]$/;

export function validateDrillHintInput(raw: unknown): DrillHintInput {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Request body must be a JSON object.');
  }
  const obj = raw as Record<string, unknown>;
  const fen = typeof obj.fen === 'string' ? obj.fen.trim() : '';
  if (!fen) throw new Error('fen is required.');
  try {
    new Chess(fen);
  } catch {
    throw new Error('Invalid FEN provided for drill hint.');
  }

  const userColor: 'w' | 'b' = obj.userColor === 'b' ? 'b' : 'w';
  const playedSan = typeof obj.playedSan === 'string' ? obj.playedSan.trim() : '';
  const bestMoveSan = typeof obj.bestMoveSan === 'string' ? obj.bestMoveSan.trim() : '';
  if (!playedSan || !bestMoveSan) {
    throw new Error('playedSan and bestMoveSan are required.');
  }

  const rawLevel = Number(obj.hintLevel);
  if (rawLevel !== 1 && rawLevel !== 2 && rawLevel !== 3) {
    throw new Error('hintLevel must be 1, 2, or 3.');
  }

  const pvSan = Array.isArray(obj.pvSan)
    ? obj.pvSan.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(0, 8)
    : undefined;

  return {
    fen,
    userColor,
    playedSan,
    bestMoveSan,
    pvSan,
    hintLevel: rawLevel,
  };
}

function getBestMoveSquares(fen: string, bestMoveSan: string): { from?: string; to?: string; piece?: string } {
  try {
    const chess = new Chess(fen);
    const move = chess.move(bestMoveSan);
    if (!move) return {};
    return { from: move.from, to: move.to, piece: move.piece };
  } catch {
    return {};
  }
}

export async function generateDrillHint(input: DrillHintInput): Promise<DrillHintResult> {
  const sideLabel = input.userColor === 'w' ? 'White' : 'Black';
  const moveMeta = getBestMoveSquares(input.fen, input.bestMoveSan);
  const pvText = input.pvSan && input.pvSan.length > 0 ? input.pvSan.join(' ') : input.bestMoveSan;

  const levelInstruction =
    input.hintLevel === 1
      ? `HINT LEVEL 1 (High-level motif only):
- Give a crisp 1-2 sentence clue about the tactical/strategic motif or board region (e.g., kingside, center, loose piece, fork, back rank, pin, simplification).
- STRICT RULE: Do NOT name the piece to move and do NOT name the destination square or exact SAN move.
- Return "focusSquare": null (do not highlight the exact destination square).`
      : input.hintLevel === 2
        ? `HINT LEVEL 2 (Piece + target idea):
- Tell the player WHICH piece to move (${moveMeta.piece ? `piece type "${moveMeta.piece.toUpperCase()}"` : 'the best piece'}${moveMeta.from ? ` currently on ${moveMeta.from}` : ''}) and what threat, target, or defensive task it addresses.
- STRICT RULE: Do NOT reveal the exact destination square (${moveMeta.to ?? 'destination'}) and do NOT print "${input.bestMoveSan}".
- Set "focusSquare" to "${moveMeta.from ?? ''}" (the origin square of the piece to move) or null if unsure.`
        : `HINT LEVEL 3 (Full winning idea):
- Explain clearly why ${input.bestMoveSan} is the winning/best move, what follow-up idea it creates (based on PV: ${pvText}), and why ${input.playedSan} fell short.
- Keep it crisp, encouraging, and 2-3 sentences max.
- Set "focusSquare" to "${moveMeta.to ?? ''}" (the key destination square) or null.`;

  const result = await generateGeminiJson<{ hint?: unknown; focusSquare?: unknown }>({
    systemInstruction:
      'You are an encouraging Chess Tactics Coach helping a player solve their own past blunder. Follow the hint-level spoiler rules strictly and output only plain JSON without markdown bold (**).',
    contents: [
      {
        role: 'user',
        parts: [
          {
            text: `Position FEN: ${input.fen}
Player side: ${sideLabel}
Player originally blundered/missed with: ${input.playedSan}
Engine best move: ${input.bestMoveSan}
Engine PV: ${pvText}

${levelInstruction}

Return ONLY valid JSON:
{
  "hint": "<concise hint string following the strict level rule>",
  "focusSquare": "<optional algebraic square like e4, or null>"
}`,
          },
        ],
      },
    ],
    thinkingLevel: 'low',
    maxOutputTokens: 2048,
    timeoutMs: 30_000,
  });

  const rawHint =
    typeof result.data?.hint === 'string' && result.data.hint.trim()
      ? result.data.hint.replace(/\*\*/g, '').trim()
      : input.hintLevel === 3
        ? `Play ${input.bestMoveSan} instead of ${input.playedSan} to follow the strongest tactical continuation.`
        : 'Look closely at forcing checks, captures, and undefended pieces.';

  const rawSquare =
    typeof result.data?.focusSquare === 'string'
      ? result.data.focusSquare.trim().toLowerCase()
      : '';

  let focusSquare: string | undefined;
  if (input.hintLevel === 1) {
    focusSquare = undefined;
  } else if (input.hintLevel === 2) {
    focusSquare = moveMeta.from && VALID_SQUARE_RE.test(moveMeta.from) ? moveMeta.from : undefined;
  } else if (VALID_SQUARE_RE.test(rawSquare)) {
    focusSquare = rawSquare;
  } else if (moveMeta.to && VALID_SQUARE_RE.test(moveMeta.to)) {
    focusSquare = moveMeta.to;
  }

  return {
    hint: rawHint,
    focusSquare,
    modelUsed: result.modelUsed,
  };
}
