import { Chess } from 'chess.js';

export type MoveClassification =
  | 'book'
  | 'brilliant'
  | 'great'
  | 'best'
  | 'excellent'
  | 'good'
  | 'inaccuracy'
  | 'mistake'
  | 'blunder';

export interface EngineScore {
  type: 'cp' | 'mate';
  /** Score from White's perspective: centipawns or mate-in-N moves (positive = White winning, negative = Black winning) */
  value: number;
}

export interface EngineLine {
  multipv: number;
  score: EngineScore;
  winPercentWhite: number;
  evalDisplay: string;
  pvUci: string[];
  pvSan: string[];
}

export interface MoveEvalInput {
  fenBefore: string;
  fenAfter: string;
  playedUci: string;
  playedSan: string;
  linesBefore: EngineLine[];
  linesAfter: EngineLine[];
  isBook?: boolean;
}

export interface MoveEvalResult {
  moveSan: string;
  moveUci: string;
  from: string;
  to: string;
  classification: MoveClassification;
  winPercentBefore: number;
  winPercentAfter: number;
  winPercentLoss: number;
  evalBefore: string;
  evalAfter: string;
  bestMoveUci: string;
  bestMoveSan: string;
  bestMoveFrom: string;
  bestMoveTo: string;
  topLines: EngineLine[];
}

const PIECE_VALUES: Record<string, number> = {
  p: 1,
  n: 3,
  b: 3,
  r: 5,
  q: 9,
  k: 0,
};

/**
 * Convert a White-perspective EngineScore into White's expected Win% (0..100).
 * Uses the standard Lichess/Chess.com logistic expected-points curve.
 */
export function scoreToWinPercent(score: EngineScore): number {
  if (score.type === 'mate') {
    if (score.value === 0) return 50;
    return score.value > 0 ? 100 : 0;
  }
  const clampedCp = Math.max(-2000, Math.min(2000, score.value));
  const raw = 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * clampedCp)) - 1);
  return Math.round(raw * 100) / 100;
}

export function formatScoreDisplay(score: EngineScore): string {
  if (score.type === 'mate') {
    const sign = score.value >= 0 ? '+' : '-';
    return `${sign}M${Math.abs(score.value)}`;
  }
  const pawns = score.value / 100;
  const sign = pawns > 0 ? '+' : '';
  return `${sign}${pawns.toFixed(2)}`;
}

/**
 * Compute material balance for the side that just moved (positive = mover ahead in material).
 */
function getMaterialBalance(fen: string, color: 'w' | 'b'): number {
  const chess = new Chess(fen);
  let balance = 0;
  for (const row of chess.board()) {
    for (const sq of row) {
      if (!sq) continue;
      const val = PIECE_VALUES[sq.type] ?? 0;
      balance += sq.color === color ? val : -val;
    }
  }
  return balance;
}

/**
 * Heuristic check for Brilliant (!!):
 * - Played move is top-ranked (or tiny win% loss <= 2.5%)
 * - Position is not already completely lost (< 25% win%) or overwhelmingly won (> 92%)
 * - The move sacrifices material (material balance drops >= 1 compared to before) or leaves a piece hanging safely
 */
function isBrilliantSacrifice(
  fenBefore: string,
  fenAfter: string,
  moverColor: 'w' | 'b',
  moverWinBefore: number,
  moverWinAfter: number,
  winLoss: number,
): boolean {
  if (winLoss > 2.5) return false;
  if (moverWinBefore < 25 || moverWinBefore > 92) return false;
  if (moverWinAfter < 45) return false;

  const matBefore = getMaterialBalance(fenBefore, moverColor);
  const matAfter = getMaterialBalance(fenAfter, moverColor);
  // Immediate sacrifice (captured less than given up, or moved into capture)
  if (matAfter < matBefore) return true;

  // Check if a non-pawn piece was placed en prise to an opponent piece
  const chessAfter = new Chess(fenAfter);
  const moves = chessAfter.moves({ verbose: true });
  for (const m of moves) {
    if (m.captured && PIECE_VALUES[m.captured] >= 3) {
      return true;
    }
  }
  return false;
}

/**
 * Classify a move in Chess.com style using Win% delta from the mover's perspective.
 */
export function classifyMove(input: MoveEvalInput): MoveEvalResult {
  const chessBefore = new Chess(input.fenBefore);
  const moverColor = chessBefore.turn(); // 'w' or 'b'

  const topLineBefore = input.linesBefore[0];
  const secondLineBefore = input.linesBefore[1];
  const topLineAfter = input.linesAfter[0];

  const whiteWinBefore = topLineBefore ? topLineBefore.winPercentWhite : 50;
  const whiteWinAfter = topLineAfter
    ? topLineAfter.winPercentWhite
    : (() => {
        const c = new Chess(input.fenAfter);
        if (c.isCheckmate()) return moverColor === 'w' ? 100 : 0;
        if (c.isDraw()) return 50;
        return whiteWinBefore;
      })();

  const moverWinBefore = moverColor === 'w' ? whiteWinBefore : 100 - whiteWinBefore;
  const moverWinAfter = moverColor === 'w' ? whiteWinAfter : 100 - whiteWinAfter;
  const winPercentLoss = Math.max(0, Math.round((moverWinBefore - moverWinAfter) * 100) / 100);

  const bestMoveUci = topLineBefore?.pvUci[0] ?? input.playedUci;
  const bestMoveSan = topLineBefore?.pvSan[0] ?? input.playedSan;
  const isEngineBest = bestMoveUci === input.playedUci;

  let classification: MoveClassification;

  if (input.isBook) {
    classification = 'book';
  } else if (
    isBrilliantSacrifice(
      input.fenBefore,
      input.fenAfter,
      moverColor,
      moverWinBefore,
      moverWinAfter,
      winPercentLoss,
    )
  ) {
    classification = 'brilliant';
  } else if (
    isEngineBest &&
    secondLineBefore &&
    (() => {
      const secondMoverWin =
        moverColor === 'w' ? secondLineBefore.winPercentWhite : 100 - secondLineBefore.winPercentWhite;
      return moverWinBefore - secondMoverWin >= 12 && moverWinAfter >= 45;
    })()
  ) {
    // Only move that holds or secures the advantage
    classification = 'great';
  } else if (isEngineBest || winPercentLoss <= 1.8) {
    classification = 'best';
  } else if (winPercentLoss <= 4.5) {
    classification = 'excellent';
  } else if (winPercentLoss <= 8.5) {
    classification = 'good';
  } else if (winPercentLoss <= 15) {
    classification = 'inaccuracy';
  } else if (winPercentLoss <= 25) {
    classification = 'mistake';
  } else {
    classification = 'blunder';
  }

  return {
    moveSan: input.playedSan,
    moveUci: input.playedUci,
    from: input.playedUci.slice(0, 2),
    to: input.playedUci.slice(2, 4),
    classification,
    winPercentBefore: whiteWinBefore,
    winPercentAfter: whiteWinAfter,
    winPercentLoss,
    evalBefore: topLineBefore ? topLineBefore.evalDisplay : '0.00',
    evalAfter: topLineAfter ? topLineAfter.evalDisplay : formatScoreDisplay({ type: 'cp', value: 0 }),
    bestMoveUci,
    bestMoveSan,
    bestMoveFrom: bestMoveUci.slice(0, 2),
    bestMoveTo: bestMoveUci.slice(2, 4),
    topLines: input.linesBefore,
  };
}

/**
 * Compute overall accuracy percentage (0..100) from an array of per-move winPercentLoss values.
 */
export function computeAccuracyPercent(winLosses: number[]): number {
  if (winLosses.length === 0) return 100;
  const scores = winLosses.map((loss) => {
    const acc = 103.1668 * Math.exp(-0.04354 * Math.max(0, loss)) - 3.1669;
    return Math.max(0, Math.min(100, acc));
  });
  const avg = scores.reduce((a, b) => a + b, 0) / scores.length;
  return Math.round(avg * 10) / 10;
}

/**
 * Select a move from MultiPV candidates calibrated to skillLevel (0..20)
 * so bot accuracy matches its strength while avoiding huge blunders and taking winning mates.
 */
export function selectMoveForSkill(
  lines: EngineLine[],
  turn: 'w' | 'b',
  skillLevel: number,
  rng: () => number = Math.random,
): string {
  const valid = lines.filter((l) => l.pvUci.length > 0);
  if (valid.length === 0) return '';

  const top = valid[0];
  const topUci = top.pvUci[0];
  if (valid.length === 1 || skillLevel >= 19) {
    return topUci;
  }

  // Spot forced mates appropriate for strength level (mate-in-1 at Beginner, <=2 at Casual, any at Intermediate+)
  const isTopWinningMate =
    top.score.type === 'mate' &&
    ((turn === 'w' && top.score.value > 0) || (turn === 'b' && top.score.value < 0));
  if (isTopWinningMate) {
    const mateIn = Math.abs(top.score.value);
    if (mateIn === 1 || (mateIn <= 2 && skillLevel >= 4) || skillLevel >= 8) {
      return topUci;
    }
  }

  const moverWin = (l: EngineLine) => (turn === 'w' ? l.winPercentWhite : 100 - l.winPercentWhite);
  const topWin = moverWin(top);

  const profile =
    skillLevel <= 2
      ? { minLoss: 2.0, maxWinLoss: 18, bestProb: 0.1, targetLoss: 10.5 }
      : skillLevel <= 5
        ? { minLoss: 1.5, maxWinLoss: 13, bestProb: 0.2, targetLoss: 7.2 }
        : skillLevel <= 9
          ? { minLoss: 0.8, maxWinLoss: 9, bestProb: 0.35, targetLoss: 4.4 }
          : skillLevel <= 14
            ? { minLoss: 0.3, maxWinLoss: 5.5, bestProb: 0.55, targetLoss: 2.6 }
            : { minLoss: 0, maxWinLoss: 2.8, bestProb: 0.78, targetLoss: 1.1 };

  // Keep only candidates that don't allow mate against us (when #1 doesn't) and stay within maxWinLoss
  const isLosingMate = (l: EngineLine) =>
    l.score.type === 'mate' &&
    ((turn === 'w' && l.score.value < 0) || (turn === 'b' && l.score.value > 0));

  const safeAlternates = valid.slice(1).filter((l) => {
    if (isLosingMate(l) && !isLosingMate(top)) return false;
    const loss = Math.max(0, topWin - moverWin(l));
    return loss <= profile.maxWinLoss;
  });

  if (safeAlternates.length === 0 || rng() < profile.bestProb) {
    return topUci;
  }

  const spreadAlternates = safeAlternates.filter(
    (l) => Math.max(0, topWin - moverWin(l)) >= profile.minLoss,
  );
  const pool = spreadAlternates.length > 0 ? spreadAlternates : safeAlternates;

  // Weight pool toward the skill's target Win% loss
  const weights = pool.map((l) => {
    const loss = Math.max(0, topWin - moverWin(l));
    const dist = Math.abs(loss - profile.targetLoss);
    return 1 / (0.4 + dist);
  });

  const totalWeight = weights.reduce((a, b) => a + b, 0);
  let pick = rng() * totalWeight;
  for (let i = 0; i < pool.length; i++) {
    pick -= weights[i];
    if (pick <= 0) return pool[i].pvUci[0];
  }

  return pool[0].pvUci[0];
}
