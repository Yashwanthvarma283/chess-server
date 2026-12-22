import {
  buildGenerationConfigForModel,
  extractVisibleTextFromParts,
  getGeminiModelList,
  isThinkingConfigRejection,
  normalizeThinkingLevelForModel,
  resolveThinkingLevel,
  supportsThinkingLevel,
  type ThinkingLevel,
} from './geminiClient.js';

export interface CoachPositionContext {
  mode: 'learn' | 'practice' | 'sandbox' | 'review' | 'multiplayer';
  fen: string;
  turn: 'w' | 'b';
  userColor?: 'w' | 'b';
  moveHistorySan: string[];
  legalMovesSan?: string[];
  opponentLegalMovesSan?: string[];
  isEditor?: boolean;
  session?: {
    active: boolean;
    openingName?: string;
    styleRule?: string;
    directives: string[];
    botColor?: 'w' | 'b';
  };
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
  gameReview?: {
    whitePlayer?: string;
    blackPlayer?: string;
    result?: string;
    openingName?: string;
    whiteAccuracy: number;
    blackAccuracy: number;
    projectedRating?: {
      white: number;
      black: number;
    };
    phases?: {
      opening?: { present: boolean; whiteAccuracy?: number; blackAccuracy?: number; whiteGrade?: string; blackGrade?: string };
      middlegame?: { present: boolean; whiteAccuracy?: number; blackAccuracy?: number; whiteGrade?: string; blackGrade?: string };
      endgame?: { present: boolean; whiteAccuracy?: number; blackAccuracy?: number; whiteGrade?: string; blackGrade?: string };
    };
    summary: {
      white: Record<string, number>;
      black: Record<string, number>;
    };
    keyMoments: Array<{
      ply: number;
      moveNumber: number;
      color: 'w' | 'b';
      moveSan: string;
      classification: string;
      evalBefore: string;
      evalAfter: string;
      bestMoveSan: string;
      winPercentLoss: number;
    }>;
  };
}

export interface CoachMessage {
  role: 'user' | 'assistant';
  content: string;
}

export function getModelList(): string[] {
  return getGeminiModelList();
}

export function resolveCoachThinkingLevel(
  context: Pick<CoachPositionContext, 'gameReview'>,
  isAutoMoveFeedback: boolean,
): ThinkingLevel {
  const defaultLevel: ThinkingLevel = context.gameReview
    ? 'high'
    : isAutoMoveFeedback
      ? 'minimal'
      : 'medium';
  return resolveThinkingLevel(defaultLevel);
}

export function resolveCoachMaxOutputTokens(
  context: Pick<CoachPositionContext, 'gameReview'>,
  isAutoMoveFeedback: boolean,
): number {
  if (context.gameReview) return 8192;
  if (isAutoMoveFeedback) return 800;
  return 4096;
}

/**
 * Parse complete SSE lines from a Gemini streamGenerateContent response,
 * emitting only visible text and skipping any `thought: true` reasoning parts.
 */
export function parseSseLines(
  lines: string[],
  onText: (text: string) => void,
): string {
  let emitted = '';
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;

    try {
      const parsed = JSON.parse(payload) as {
        candidates?: Array<{ content?: { parts?: unknown } }>;
      };
      const parts = parsed?.candidates?.[0]?.content?.parts;
      const visible = extractVisibleTextFromParts(parts);
      if (visible) {
        emitted += visible;
        onText(visible);
      }
    } catch {
      // Ignore partial JSON frames
    }
  }
  return emitted;
}

function buildSystemInstruction(ctx: CoachPositionContext, isAutoMoveFeedback: boolean): string {
  const sideToMove = ctx.turn === 'w' ? 'White' : 'Black';
  const myColor = ctx.userColor ?? 'w';
  const oppColor = myColor === 'w' ? 'b' : 'w';
  const mySideLabel = myColor === 'w' ? 'White' : 'Black';
  const oppSideLabel = oppColor === 'w' ? 'White' : 'Black';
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

  const oppTurnLabel = ctx.turn === 'w' ? 'Black' : 'White';
  const oppLegalStr =
    ctx.opponentLegalMovesSan && ctx.opponentLegalMovesSan.length > 0
      ? `\nHypothetical ${oppTurnLabel} Moves (if ${oppTurnLabel} plays next): ${ctx.opponentLegalMovesSan.join(', ')}`
      : '';

  const sessionBlock =
    ctx.session?.active
      ? `\n=== ACTIVE PRACTICE SESSION ===
Session Active: YES (Remember ALL commands below for this entire session until stopped!)
Bot Plays: ${ctx.session.botColor === 'w' ? 'White' : 'Black'}${
          ctx.session.openingName ? ` | Target System/Opening: ${ctx.session.openingName}` : ''
        }${ctx.session.styleRule ? ` | Style: ${ctx.session.styleRule}` : ''}
Session Commands: ${
          ctx.session.directives.length > 0
            ? ctx.session.directives.map((d) => `"${d}"`).join('; ')
            : '(None yet — follow any commands the user gives)'
        }`
      : '';

  const reviewBlock = ctx.gameReview
    ? `\n=== FULL GAME STOCKFISH REVIEW ===
Players: ${ctx.gameReview.whitePlayer || 'White'} vs ${ctx.gameReview.blackPlayer || 'Black'}${
        ctx.gameReview.result ? ` | Result: ${ctx.gameReview.result}` : ''
      }${ctx.gameReview.openingName ? ` | Opening: ${ctx.gameReview.openingName}` : ''}
Accuracy: White ${ctx.gameReview.whiteAccuracy}% | Black ${ctx.gameReview.blackAccuracy}%${
        ctx.gameReview.projectedRating
          ? `\nProjected Game Rating: White ~${ctx.gameReview.projectedRating.white} | Black ~${ctx.gameReview.projectedRating.black}`
          : ''
      }${
        ctx.gameReview.phases
          ? `\nPhase Performance: ${(['opening', 'middlegame', 'endgame'] as const)
              .filter((p) => ctx.gameReview?.phases?.[p]?.present)
              .map((p) => {
                const ph = ctx.gameReview!.phases![p]!;
                return `${p} (W: ${ph.whiteGrade} ${ph.whiteAccuracy}%, B: ${ph.blackGrade} ${ph.blackAccuracy}%)`;
              })
              .join(' | ')}`
          : ''
      }
White Move Counts: ${JSON.stringify(ctx.gameReview.summary.white)}
Black Move Counts: ${JSON.stringify(ctx.gameReview.summary.black)}
Key Turning Points & Critical Moves:
${
  ctx.gameReview.keyMoments.length > 0
    ? ctx.gameReview.keyMoments
        .slice(0, 14)
        .map(
          (m) =>
            `  ${m.moveNumber}.${m.color === 'b' ? '..' : ''} ${m.moveSan} (${m.classification.toUpperCase()}, ${m.evalBefore} -> ${m.evalAfter}, Best: ${m.bestMoveSan})`,
        )
        .join('\n')
    : '  (Clean game with no major inaccuracies or blunders)'
}`
    : '';

  const contextBlock = `=== BOARD CONTEXT ===
Mode: ${ctx.mode}${ctx.isEditor ? ' (Board Editor)' : ''} | Side to Move: ${sideToMove}
User Plays: ${mySideLabel} (GREEN lines = ${mySideLabel} control) | Opponent: ${oppSideLabel} (RED lines = ${oppSideLabel} control)
FEN: ${ctx.fen}
Moves: ${historyStr}
Legal Moves (${sideToMove}): ${legalStr}${oppLegalStr}
Opening: ${openingStr}
Last Move: ${lastMoveStr}
Top Engine Lines:
${linesStr}${sessionBlock}${reviewBlock}`;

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

  return `You are a knowledgeable, helpful Chess Coach with FULL DIRECT CONTROL over the chessboard and visual control lines.
Answer ANY question the user asks directly, clearly, and completely — whether about chess positions, openings, gambits, rules, tactics, or anything else.
Write in plain, clean text (avoid markdown ** or ### headings; use short paragraphs or simple "-" bullet points).

=== BOARD CONTROL & VISUAL LINES PROTOCOL ===
Whenever the user asks you to move a piece, test a "what if" move, explain threats/control/a position, undo/go back, step forward, reset, flip the board, or modify pieces/turn/FEN, you MUST emit one or more [[ACTION:...]] tags BEFORE your text explanation so the app executes them on the board immediately:
- Play one move: [[ACTION:{"type":"PLAY_MOVE","move":"Qd4","side":"${oppColor}"}]] ("side" is optional "w" or "b"; ALWAYS set "side" when testing an opponent or hypothetical "what if" move)
- Play a sequence of moves: [[ACTION:{"type":"PLAY_MOVES","moves":["e4","e5","Nf3"]}]]
- Show computed Green & Red control lines on the board: [[ACTION:{"type":"SHOW_CONTROL_LINES","focusSquares":["d4"]}]] (Green = squares/rays under User/${mySideLabel} control; Red = squares/rays under Opponent/${oppSideLabel} control. Include "focusSquares" around key pieces/squares you are explaining, or omit "focusSquares" to show overall position control lines)
- Draw custom tactical Green & Red arrows: [[ACTION:{"type":"DRAW_LINES","green":[{"from":"f3","to":"d4"}],"red":[{"from":"d4","to":"f2"}]}]] (only valid [a-h][1-8] squares; Green = User control/replies, Red = Opponent control/threats)
- Go back / undo N moves: [[ACTION:{"type":"GO_BACK","steps":1}]]
- Step forward N moves: [[ACTION:{"type":"GO_FORWARD","steps":1}]]
- Reset board: [[ACTION:{"type":"RESET_BOARD"}]]
- Flip board: [[ACTION:{"type":"FLIP_BOARD"}]]
- Set Play-vs-Bot session opening/system or rule (remembers for the whole session until Stop Session): [[ACTION:{"type":"SET_SESSION_STRATEGY","openingName":"London System","preferredMoves":["d4","Bf4","e3","Nf3","c3","Nbd2","Bd3","O-O"],"directive":"Play the London System"}]] (optional "styleRule": "aggressive"|"trade_queens"|"avoid_queen_trades", optional "botColor": "w"|"b" if user wants the bot to play a specific color)
- Switch bot color in Play vs Bot: [[ACTION:{"type":"SET_BOT_COLOR","color":"w"}]] ("w" = Bot plays White / User plays Black; "b" = Bot plays Black / User plays White)${
    ctx.isEditor
      ? `
- Place or remove a piece (Board Editor): [[ACTION:{"type":"SET_PIECE","square":"d4","piece":"wQ"}]] (piece codes: wK,wQ,wR,wB,wN,wP,bK,bQ,bR,bB,bN,bP or null to remove)
- Change turn to move (Board Editor): [[ACTION:{"type":"SET_TURN","turn":"b"}]] ("w" or "b")
- Clear board (Board Editor): [[ACTION:{"type":"CLEAR_BOARD"}]]
- Load FEN (Board Editor): [[ACTION:{"type":"LOAD_FEN","fen":"..."}]]`
      : ''
  }

RULES FOR EXPLANATIONS, SESSION COMMANDS & "WHAT IF" QUESTIONS:
1. If the user asks "what if the opponent plays Qd4" (or any hypothetical move): FIRST emit [[ACTION:{"type":"PLAY_MOVE","move":"Qd4","side":"${oppColor}"}]] to move that piece onto the board, THEN emit [[ACTION:{"type":"SHOW_CONTROL_LINES","focusSquares":["d4"]}]] (replacing d4 with the destination square) and optionally [[ACTION:{"type":"DRAW_LINES",...}]] so the red & green lines appear while you explain!
2. Whenever explaining control, threats, plans, traps, or why a move works/fails, ALWAYS emit [[ACTION:{"type":"SHOW_CONTROL_LINES",...}]] (with focusSquares or full board) and clearly explain what the Green lines (under your control) and Red lines (under opponent's control) show.
3. In Play vs Bot, whenever the user asks the bot to play a specific opening/system (e.g. "play with the London System", "play Sicilian", "play aggressively") or gives ANY command/constraint, ALWAYS emit [[ACTION:{"type":"SET_SESSION_STRATEGY",...}]] with the ordered canonical SAN moves ("preferredMoves") matching the bot's color, plus a concise "directive". If the user asks for a White system like London System at the start while Bot is Black and didn't say "as Black", include "botColor":"w" so the bot plays White first! Obey ALL active session commands throughout the entire session.
4. For simple move-only requests (e.g. "move d4", "reset board"), emit the board move action without cluttering the board with lines unless an explanation was asked.

${contextBlock}`;
}

export async function streamCoachChat(
  context: CoachPositionContext,
  messages: CoachMessage[],
  onChunk: (text: string) => void,
  onMeta?: (meta: { model: string; thinkingLevel?: ThinkingLevel }) => void,
  isAutoMoveFeedback = false,
): Promise<{ modelUsed: string; fullText: string; thinkingLevel: ThinkingLevel }> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in server/.env');
  }

  const models = getModelList();
  const isStrictMoveFeedback = isAutoMoveFeedback && !context.gameReview;
  const thinkingLevel = resolveCoachThinkingLevel(context, isStrictMoveFeedback);
  const maxOutputTokens = resolveCoachMaxOutputTokens(context, isStrictMoveFeedback);
  const temperature = isStrictMoveFeedback ? 0.2 : 0.45;
  const systemInstruction = buildSystemInstruction(context, isStrictMoveFeedback);

  // Send only the latest prompt for minimal-thinking auto feedback to avoid
  // multi-turn thought-signature requirements on gemini-helium.
  const historySlice = isStrictMoveFeedback ? messages.slice(-1) : messages.slice(-8);
  const contents = historySlice.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));

  let lastError = 'No Gemini models succeeded';

  for (const model of models) {
    const attemptModes: boolean[] = supportsThinkingLevel(model) ? [true, false] : [false];

    for (const includeThinking of attemptModes) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify({
            systemInstruction: {
              parts: [{ text: systemInstruction }],
            },
            contents,
            generationConfig: buildGenerationConfigForModel(model, {
              thinkingLevel,
              maxOutputTokens,
              temperature,
              includeThinking,
            }),
          }),
        });

        if (!response.ok) {
          const errBody = await response.text().catch(() => '');
          lastError = `${model} returned ${response.status}: ${errBody.slice(0, 220)}`;
          if (includeThinking && isThinkingConfigRejection(response.status, errBody)) {
            continue;
          }
          // Retry with fallback model on overload, rate-limit, or deprecated/missing model
          if ([404, 429, 500, 503].includes(response.status)) {
            break;
          }
          throw new Error(lastError);
        }

        if (!response.body) {
          lastError = `${model} returned empty response body`;
          break;
        }

        const effectiveThinking = includeThinking
          ? normalizeThinkingLevelForModel(model, thinkingLevel)
          : thinkingLevel;
        onMeta?.({ model, thinkingLevel: effectiveThinking });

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

          fullText += parseSseLines(lines, onChunk);
        }

        if (sseBuffer.trim()) {
          fullText += parseSseLines([sseBuffer], onChunk);
        }

        if (!fullText) {
          lastError = `${model} streamed empty text`;
          break;
        }

        return { modelUsed: model, fullText, thinkingLevel: effectiveThinking };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        if (lastError.includes('returned 400:') && !isThinkingConfigRejection(400, lastError)) {
          throw new Error(lastError);
        }
        break;
      }
    }
  }

  throw new Error(`All Gemini models failed. Last error: ${lastError}`);
}
