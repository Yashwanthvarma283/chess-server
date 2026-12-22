import { Chess } from 'chess.js';
import { generateGeminiJson } from './geminiClient.js';

export type SupportedBoardMimeType =
  | 'image/png'
  | 'image/jpeg'
  | 'image/webp'
  | 'application/pdf';

export interface ScanBoardInput {
  imageBase64: string;
  mimeType: SupportedBoardMimeType;
  orientationHint?: 'auto' | 'white' | 'black';
  turnHint?: 'auto' | 'w' | 'b';
}

export interface ScanBoardResult {
  fen: string;
  orientationDetected: 'white' | 'black';
  confidence: 'high' | 'medium' | 'low';
  notes: string;
  warnings: string[];
  modelUsed: string;
}

export class BoardNotFoundError extends Error {
  public readonly statusCode = 422;
  constructor(message: string) {
    super(message);
    this.name = 'BoardNotFoundError';
  }
}

export class InvalidBoardInputError extends Error {
  public readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'InvalidBoardInputError';
  }
}

const SUPPORTED_MIME_TYPES = new Set<SupportedBoardMimeType>([
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/pdf',
]);

const MAX_DECODED_BYTES = 9 * 1024 * 1024; // Fits comfortably under 12MB JSON limit after base64 expansion
const FILES = 'abcdefgh';

export function stripBase64DataUrlPrefix(raw: string): string {
  const trimmed = raw.trim();
  const commaIdx = trimmed.indexOf(',');
  if (trimmed.startsWith('data:') && commaIdx !== -1) {
    return trimmed.slice(commaIdx + 1).replace(/\s+/g, '');
  }
  return trimmed.replace(/\s+/g, '');
}

function expandRank(rankStr: string): string[] | null {
  const squares: string[] = [];
  for (const ch of rankStr) {
    if (/[1-8]/.test(ch)) {
      const count = Number(ch);
      for (let i = 0; i < count; i++) squares.push('');
    } else if (/[PNBRQKpnbrqk]/.test(ch)) {
      squares.push(ch);
    } else {
      return null;
    }
  }
  return squares.length === 8 ? squares : null;
}

function sanitizeCastlingRights(
  boardGrid: string[][],
  rawCastling: string,
): { castling: string; warning?: string } {
  if (!rawCastling || rawCastling === '-') {
    return { castling: '-' };
  }

  // boardGrid[0] = rank 8, boardGrid[7] = rank 1; col 0 = file a, col 7 = file h
  const e1 = boardGrid[7][4];
  const h1 = boardGrid[7][7];
  const a1 = boardGrid[7][0];
  const e8 = boardGrid[0][4];
  const h8 = boardGrid[0][7];
  const a8 = boardGrid[0][0];

  let next = '';
  if (rawCastling.includes('K') && e1 === 'K' && h1 === 'R') next += 'K';
  if (rawCastling.includes('Q') && e1 === 'K' && a1 === 'R') next += 'Q';
  if (rawCastling.includes('k') && e8 === 'k' && h8 === 'r') next += 'k';
  if (rawCastling.includes('q') && e8 === 'k' && a8 === 'r') next += 'q';

  const normalized = next || '-';
  const cleanedRaw = rawCastling.replace(/[^KQkq]/g, '') || '-';
  if (normalized !== cleanedRaw) {
    return {
      castling: normalized,
      warning: `Adjusted castling rights from "${rawCastling}" to "${normalized}" based on King/Rook placement.`,
    };
  }
  return { castling: normalized };
}

function isValidEnPassantSquare(
  boardGrid: string[][],
  ep: string,
  turn: 'w' | 'b',
): boolean {
  if (!/^[a-h][36]$/.test(ep)) return false;
  const fileIdx = FILES.indexOf(ep[0]);
  const rank = Number(ep[1]);

  if (turn === 'w' && rank !== 6) return false;
  if (turn === 'b' && rank !== 3) return false;

  const targetRow = 8 - rank;
  const pawnRow = turn === 'w' ? 8 - 5 : 8 - 4;
  const startRow = turn === 'w' ? 8 - 7 : 8 - 2;
  const expectedEnemyPawn = turn === 'w' ? 'p' : 'P';

  return (
    boardGrid[targetRow][fileIdx] === '' &&
    boardGrid[startRow][fileIdx] === '' &&
    boardGrid[pawnRow][fileIdx] === expectedEnemyPawn
  );
}

/**
 * Strictly validate and safely normalize a FEN string returned by Gemini.
 * Supports 4-, 5-, and 6-field FENs, repairs invalid castling/en-passant fields
 * with explicit warnings, and verifies king counts, pawn ranks, and chess.js legality.
 */
export function validateAndNormalizeFen(
  rawFen: string,
  turnHint?: 'auto' | 'w' | 'b',
): { fen: string; warnings: string[] } {
  const warnings: string[] = [];
  const trimmed = String(rawFen ?? '').trim().replace(/\s+/g, ' ');
  if (!trimmed) {
    throw new BoardNotFoundError('No chess position was detected in the uploaded image or PDF.');
  }

  const tokens = trimmed.split(' ');
  if (tokens.length < 1 || tokens.length > 6) {
    throw new BoardNotFoundError(`Invalid FEN field count (${tokens.length}): "${trimmed}"`);
  }

  const placement = tokens[0];
  const ranks = placement.split('/');
  if (ranks.length !== 8) {
    throw new BoardNotFoundError(
      `Detected board has ${ranks.length} ranks instead of 8. Try cropping closer to the chessboard.`,
    );
  }

  const grid: string[][] = [];
  let whiteKings = 0;
  let blackKings = 0;

  for (let r = 0; r < 8; r++) {
    const row = expandRank(ranks[r]);
    if (!row) {
      throw new BoardNotFoundError(
        `Rank ${8 - r} ("${ranks[r]}") does not sum to 8 valid squares. Please upload a clearer image.`,
      );
    }
    for (let c = 0; c < 8; c++) {
      const piece = row[c];
      if (piece === 'K') whiteKings++;
      if (piece === 'k') blackKings++;
      if ((piece === 'P' || piece === 'p') && (r === 0 || r === 7)) {
        throw new BoardNotFoundError(
          `Invalid pawn detected on rank ${8 - r} (${FILES[c]}${8 - r}). Please double-check the image or retry with a clearer crop.`,
        );
      }
    }
    grid.push(row);
  }

  if (whiteKings !== 1 || blackKings !== 1) {
    throw new BoardNotFoundError(
      `Expected exactly 1 White King and 1 Black King, but detected ${whiteKings} White and ${blackKings} Black. Make sure the full board is visible.`,
    );
  }

  // Active color
  let turn: 'w' | 'b' = tokens[1] === 'b' ? 'b' : 'w';
  if (tokens.length < 2 || (tokens[1] !== 'w' && tokens[1] !== 'b')) {
    warnings.push('Side to move was missing or unclear; defaulted to White (w).');
    turn = 'w';
  }
  if (turnHint === 'w' || turnHint === 'b') {
    if (turn !== turnHint) {
      warnings.push(`Turn set to ${turnHint === 'w' ? 'White' : 'Black'} per your hint.`);
    }
    turn = turnHint;
  }

  // Castling rights
  const rawCastling = tokens[2] ?? '-';
  if (tokens.length < 3) {
    warnings.push('Castling rights were omitted; normalized to "-" and inferred from placement.');
  }
  const castlingRes = sanitizeCastlingRights(grid, rawCastling);
  if (castlingRes.warning) {
    warnings.push(castlingRes.warning);
  }

  // En passant
  let ep = tokens[3] ?? '-';
  if (tokens.length < 4) {
    ep = '-';
  } else if (ep !== '-' && !isValidEnPassantSquare(grid, ep, turn)) {
    warnings.push(`Cleared invalid en passant square "${ep}".`);
    ep = '-';
  }

  // Halfmove & fullmove clocks
  const rawHalf = tokens[4];
  const parsedHalf = rawHalf !== undefined ? Number(rawHalf) : NaN;
  const halfmove = Number.isInteger(parsedHalf) && parsedHalf >= 0 ? parsedHalf : 0;

  const rawFull = tokens[5];
  const parsedFull = rawFull !== undefined ? Number(rawFull) : NaN;
  const fullmove = Number.isInteger(parsedFull) && parsedFull >= 1 ? parsedFull : 1;

  if (tokens.length === 4) {
    warnings.push('Normalized 4-field FEN to standard 6-field FEN (added halfmove 0 and fullmove 1).');
  } else if (tokens.length < 6) {
    warnings.push('Filled missing clock fields to produce a standard 6-field FEN.');
  }

  const normalizedFen = `${placement} ${turn} ${castlingRes.castling} ${ep} ${halfmove} ${fullmove}`;

  try {
    new Chess(normalizedFen);
    // Explicitly verify the side NOT to move is not already in check
    // (chess.js v1.1 does not reject every such FEN in its constructor).
    const opponentTurn = turn === 'w' ? 'b' : 'w';
    const flippedFen = `${placement} ${opponentTurn} ${castlingRes.castling} - ${halfmove} ${fullmove}`;
    const flippedBoard = new Chess(flippedFen);
    if (flippedBoard.inCheck()) {
      throw new Error(
        `${opponentTurn === 'w' ? 'White' : 'Black'} King is already in check while it is ${
          turn === 'w' ? 'White' : 'Black'
        } to move`,
      );
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'Illegal chess position';
    throw new BoardNotFoundError(
      `Detected position is illegal (${detail}). Try setting the Turn-to-move hint or uploading a clearer screenshot.`,
    );
  }

  return { fen: normalizedFen, warnings };
}

interface RawScannerJson {
  noBoardDetected?: boolean;
  fen?: string;
  orientationDetected?: string;
  confidence?: string;
  notes?: string;
  warnings?: unknown;
}

export async function scanBoardImage(input: ScanBoardInput): Promise<ScanBoardResult> {
  if (!input || !SUPPORTED_MIME_TYPES.has(input.mimeType)) {
    throw new InvalidBoardInputError(
      'Unsupported file type. Upload a PNG, JPEG, WEBP image, or PDF document.',
    );
  }

  const base64Data = stripBase64DataUrlPrefix(input.imageBase64 || '');
  if (!base64Data) {
    throw new InvalidBoardInputError('Image or PDF data is empty.');
  }

  const estimatedBytes = Math.floor((base64Data.length * 3) / 4);
  if (estimatedBytes > MAX_DECODED_BYTES) {
    throw new InvalidBoardInputError('Uploaded file is too large (max 9 MB).');
  }

  const orientationHint = input.orientationHint ?? 'auto';
  const turnHint = input.turnHint ?? 'auto';

  const systemInstruction = `You are a precision chess diagram & board-recognition vision engine.
Your job is to inspect the provided image or PDF page and transcribe the exact 8x8 chessboard into FEN notation.
Be meticulous about every single rank (8 down to 1) and file (a through h), piece colors (uppercase = White, lowercase = Black), and piece silhouettes (distinguish Queen vs King, Bishop vs Pawn, Knight vs Bishop).
If the document is a PDF with multiple diagrams, transcribe the primary / clearest full 8x8 chessboard diagram and note which diagram you read.
If there is NO recognizable chessboard diagram in the input, return {"noBoardDetected": true, "fen": "", "orientationDetected": "white", "confidence": "low", "notes": "No chessboard detected.", "warnings": []}.
Output ONLY strict JSON matching the requested schema.`;

  const prompt = `Analyze this chess image/PDF and return ONLY valid JSON with these exact keys:
{
  "noBoardDetected": false,
  "fen": "<6-field FEN: placement activeColor castling enPassant halfmove fullmove>",
  "orientationDetected": "white" | "black",
  "confidence": "high" | "medium" | "low",
  "notes": "<brief 1-2 sentence note on board source, clarity, or diagram selected>",
  "warnings": ["<any uncertain squares, obscured pieces, or guessed turn/castling>"]
}

User hints:
- Orientation hint: ${
    orientationHint === 'auto'
      ? 'Auto-detect using rank/file coordinate labels or piece starting sides (rank 1 at bottom = "white", rank 8 at bottom = "black").'
      : orientationHint === 'white'
        ? 'White pieces start at the bottom (rank 1 at bottom, file a on left).'
        : 'Black pieces start at the bottom (rank 8 at bottom, file h on left).'
  }
- Turn-to-move hint: ${
    turnHint === 'auto'
      ? 'Auto-detect from visual indicators/captions/annotations; default to "w" if unspecified.'
      : `Use "${turnHint}" (${turnHint === 'w' ? 'White' : 'Black'} to move).`
  }

CRITICAL ACCURACY CHECKS before answering:
1. Verify all 8 ranks in the FEN sum to exactly 8 squares each.
2. Verify rank 8 is listed first and rank 1 last (remember to reverse rows/files if Black is at the bottom!).
3. Verify there is exactly 1 White King (K) and 1 Black King (k).
4. Verify no pawns (P or p) appear on rank 1 or rank 8.
5. Verify castling rights only include K/Q/k/q if those Kings and Rooks sit on e1/h1/a1/e8/h8/a8.
6. Verify the side NOT to move is not currently in check.`;

  const result = await generateGeminiJson<RawScannerJson>({
    systemInstruction,
    contents: [
      {
        role: 'user',
        parts: [
          {
            inlineData: {
              mimeType: input.mimeType,
              data: base64Data,
            },
          },
          { text: prompt },
        ],
      },
    ],
    thinkingLevel: 'medium',
    maxOutputTokens: 4096,
    timeoutMs: 60_000,
  });

  const raw = result.data;
  if (!raw || typeof raw !== 'object') {
    throw new BoardNotFoundError('Could not interpret the board scanner response.');
  }

  if (raw.noBoardDetected === true || !raw.fen || typeof raw.fen !== 'string' || !raw.fen.trim()) {
    throw new BoardNotFoundError(
      typeof raw.notes === 'string' && raw.notes.trim()
        ? raw.notes.trim()
        : 'No chessboard was detected in the uploaded image or PDF.',
    );
  }

  const normalized = validateAndNormalizeFen(raw.fen, turnHint);
  const modelWarnings = Array.isArray(raw.warnings)
    ? raw.warnings.filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
    : [];

  const orientationDetected: 'white' | 'black' =
    orientationHint === 'white' || orientationHint === 'black'
      ? orientationHint
      : raw.orientationDetected === 'black'
        ? 'black'
        : 'white';

  const confidence: 'high' | 'medium' | 'low' =
    raw.confidence === 'high' || raw.confidence === 'medium' || raw.confidence === 'low'
      ? raw.confidence
      : 'medium';

  return {
    fen: normalized.fen,
    orientationDetected,
    confidence,
    notes: typeof raw.notes === 'string' ? raw.notes.trim() : '',
    warnings: Array.from(new Set([...modelWarnings, ...normalized.warnings])),
    modelUsed: result.modelUsed,
  };
}
