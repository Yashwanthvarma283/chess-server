import { Chess, type Color, type PieceSymbol, type Square } from 'chess.js';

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

const SEE_KING_VALUE = 100;

/**
 * Convert a White-perspective EngineScore into White's expected Win% (0..100).
 * Matches the Chess.com / Lichess logistic expected-points curve.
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
 * Count total non-pawn, non-king material on the board (used to detect endgame phase).
 */
export function getTotalMinorMajorMaterial(fen: string): number {
  const chess = new Chess(fen);
  let total = 0;
  for (const row of chess.board()) {
    for (const sq of row) {
      if (!sq) continue;
      if (sq.type !== 'p' && sq.type !== 'k') {
        total += PIECE_VALUES[sq.type] ?? 0;
      }
    }
  }
  return total;
}

/**
 * Compute material balance for `color` (positive = ahead in material).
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

function getSeeValue(type: PieceSymbol): number {
  return type === 'k' ? SEE_KING_VALUE : (PIECE_VALUES[type] ?? 0);
}

/**
 * Estimate Static Exchange Evaluation (SEE) from the perspective of the piece's owner
 * sitting on `targetSquare` if the opponent initiates captures on that square.
 * Returns <= -2 when the opponent can win at least 2 points of material on `targetSquare`.
 */
function estimateOwnerSeeAfterOpponentCapture(
  fen: string,
  targetSquare: Square,
  ownerColor: Color,
): number {
  const sim = new Chess(fen);
  const targetPiece = sim.get(targetSquare);
  if (!targetPiece || targetPiece.color !== ownerColor) return 0;

  // Force turn to the side that wants to capture on targetSquare
  const opponentColor: Color = ownerColor === 'w' ? 'b' : 'w';
  if (sim.turn() !== opponentColor) {
    const parts = fen.split(' ');
    parts[1] = opponentColor;
    parts[3] = '-';
    try {
      sim.load(parts.join(' '));
    } catch {
      return 0;
    }
  }

  // Track net material swing for ownerColor along the single-square capture sequence
  const gains: number[] = [];
  let currentPieceValue = getSeeValue(targetPiece.type);
  let sideToCapture: Color = opponentColor;
  let ownerDelta = 0;

  for (let depth = 0; depth < 8; depth++) {
    const legal = sim
      .moves({ verbose: true })
      .filter((m) => m.to === targetSquare);
    if (legal.length === 0) break;

    // Pick least valuable attacker
    legal.sort((a, b) => getSeeValue(a.piece) - getSeeValue(b.piece));
    const bestCap = legal[0];

    // Don't sacrifice a king if the square is still defended, unless forced
    if (bestCap.piece === 'k') {
      const moved = sim.move({ from: bestCap.from, to: bestCap.to, promotion: bestCap.promotion });
      if (!moved) break;
      if (sideToCapture === ownerColor) ownerDelta += currentPieceValue;
      else ownerDelta -= currentPieceValue;
      gains.push(ownerDelta);
      break;
    }

    const moved = sim.move({ from: bestCap.from, to: bestCap.to, promotion: bestCap.promotion });
    if (!moved) break;

    if (sideToCapture === ownerColor) {
      ownerDelta += currentPieceValue;
    } else {
      ownerDelta -= currentPieceValue;
    }
    gains.push(ownerDelta);

    currentPieceValue = moved.promotion ? getSeeValue(moved.promotion) : getSeeValue(moved.piece);
    sideToCapture = sideToCapture === 'w' ? 'b' : 'w';
  }

  if (gains.length === 0) return 0;

  // Minimax backwards: opponent stops when continuing helps owner, owner stops when continuing hurts owner
  let bestForNext = gains[gains.length - 1];
  for (let i = gains.length - 2; i >= 0; i--) {
    const isOwnerChoice = i % 2 === 1;
    bestForNext = isOwnerChoice
      ? Math.max(gains[i], bestForNext)
      : Math.min(gains[i], bestForNext);
  }
  return bestForNext;
}

/**
 * Strict Chess.com-style Brilliant (!!) detector:
 * - Never triggers on book moves, forced moves (<3 legal moves), or already-winning positions (>84% win%).
 * - Must be essentially the engine's #1 choice (winLoss <= 1.0%) and leave mover >= 47% win%.
 * - Must genuinely sacrifice >= 2 points of material on the destination square (or a newly exposed piece >= 3)
 *   verified via Static Exchange Evaluation (SEE), so normal trades & already-defended pieces never trigger it.
 */
function isBrilliantSacrifice(
  fenBefore: string,
  fenAfter: string,
  moverColor: 'w' | 'b',
  playedUci: string,
  isEngineBest: boolean,
  moverWinBefore: number,
  moverWinAfter: number,
  winLoss: number,
): boolean {
  if (!isEngineBest && winLoss > 1.0) return false;
  if (winLoss > 1.0) return false;
  if (moverWinBefore < 20 || moverWinBefore > 84) return false;
  if (moverWinAfter < 47) return false;

  const chessBefore = new Chess(fenBefore);
  const legalCount = chessBefore.moves().length;
  if (legalCount < 3) return false;

  const toSq = playedUci.slice(2, 4) as Square;
  const chessAfter = new Chess(fenAfter);
  if (chessAfter.isCheckmate()) return false;

  const matBefore = getMaterialBalance(fenBefore, moverColor);
  const matAfter = getMaterialBalance(fenAfter, moverColor);
  const gainOnMove = matAfter - matBefore;

  // 1. Did the moved piece itself enter a net material sacrifice (>= 2 points down relative to before the move)?
  const movedPieceAfter = chessAfter.get(toSq);
  if (movedPieceAfter && movedPieceAfter.color === moverColor && movedPieceAfter.type !== 'p') {
    const see = estimateOwnerSeeAfterOpponentCapture(fenAfter, toSq, moverColor);
    if (gainOnMove + see <= -2) {
      return true;
    }
  }

  // 2. Did the move newly leave another valuable friendly piece (>= 3) hanging for net >= 2 loss?
  const boardAfter = chessAfter.board();
  for (const row of boardAfter) {
    for (const cell of row) {
      if (!cell || cell.color !== moverColor) continue;
      if (PIECE_VALUES[cell.type] < 3) continue;
      if (cell.square === toSq) continue;

      const seeAfter = estimateOwnerSeeAfterOpponentCapture(fenAfter, cell.square, moverColor);
      if (gainOnMove + seeAfter <= -2) {
        // Only count as a sacrifice if it wasn't already losing by the same amount before
        const pieceBefore = chessBefore.get(cell.square);
        const seeBefore =
          pieceBefore && pieceBefore.color === moverColor
            ? estimateOwnerSeeAfterOpponentCapture(fenBefore, cell.square, moverColor)
            : 0;
        if (seeAfter < seeBefore - 1) {
          return true;
        }
      }
    }
  }

  // 3. Immediate material drop where mover already gave up >= 2 points (e.g. desperado/recapture)
  if (gainOnMove <= -2) {
    return true;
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

  const bestMoveUci = topLineBefore?.pvUci[0] ?? input.playedUci;
  const bestMoveSan = topLineBefore?.pvSan[0] ?? input.playedSan;
  const isEngineBest = bestMoveUci === input.playedUci;

  // Never penalize #1 engine move or book move for depth horizon noise between fenBefore and fenAfter
  const rawWinLoss = Math.max(0, Math.round((moverWinBefore - moverWinAfter) * 100) / 100);
  const winPercentLoss = input.isBook || isEngineBest ? 0 : rawWinLoss;

  let classification: MoveClassification;

  if (input.isBook) {
    classification = 'book';
  } else if (
    isBrilliantSacrifice(
      input.fenBefore,
      input.fenAfter,
      moverColor,
      input.playedUci,
      isEngineBest,
      moverWinBefore,
      moverWinAfter,
      winPercentLoss,
    )
  ) {
    classification = 'brilliant';
  } else if (
    isEngineBest &&
    moverWinBefore <= 88 &&
    secondLineBefore &&
    (() => {
      const secondMoverWin =
        moverColor === 'w' ? secondLineBefore.winPercentWhite : 100 - secondLineBefore.winPercentWhite;
      return moverWinBefore - secondMoverWin >= 14 && moverWinAfter >= 46;
    })()
  ) {
    classification = 'great';
  } else if (isEngineBest || winPercentLoss <= 1.2) {
    classification = 'best';
  } else if (winPercentLoss <= 3.0) {
    classification = 'excellent';
  } else if (winPercentLoss <= 6.5) {
    classification = 'good';
  } else if (winPercentLoss <= 12.5) {
    classification = 'inaccuracy';
  } else if (winPercentLoss <= 22.0) {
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

export function moveLossToAccuracy(winPercentLoss: number): number {
  const loss = Math.max(0, winPercentLoss);
  if (loss <= 0.4) return 100;
  const acc = 103.1668 * Math.exp(-0.04354 * loss) - 3.1669;
  return Math.max(0, Math.min(100, acc));
}

/**
 * Compute Chess.com / Lichess CAPS-style accuracy percentage (0..100)
 * combining volatility-weighted mean and harmonic mean across moves.
 */
export function computeAccuracyPercent(
  winLosses: number[],
  moverWinPercentsBefore?: number[],
): number {
  if (winLosses.length === 0) return 100;

  const accuracies = winLosses.map(moveLossToAccuracy);
  const n = accuracies.length;

  // Harmonic mean gives proper weight to blunders without letting 15 trivial moves hide them
  const harmonicSum = accuracies.reduce((sum, acc) => sum + 1 / Math.max(2, acc), 0);
  const harmonicMean = n / harmonicSum;

  // Volatility-weighted mean when win% history is available
  let weightedMean: number;
  if (moverWinPercentsBefore && moverWinPercentsBefore.length === n && n >= 3) {
    const windowSize = Math.min(Math.max(2, Math.round(n / 8)), 8);
    let weightSum = 0;
    let accWeightedSum = 0;

    for (let i = 0; i < n; i++) {
      const start = Math.max(0, i - Math.floor(windowSize / 2));
      const end = Math.min(n, start + windowSize);
      const slice = moverWinPercentsBefore.slice(start, end);
      const mean = slice.reduce((a, b) => a + b, 0) / slice.length;
      const variance = slice.reduce((a, b) => a + (b - mean) ** 2, 0) / slice.length;
      const stdDev = Math.sqrt(variance);
      const weight = Math.max(0.5, Math.min(12, stdDev));
      weightSum += weight;
      accWeightedSum += accuracies[i] * weight;
    }
    weightedMean = weightSum > 0 ? accWeightedSum / weightSum : accuracies.reduce((a, b) => a + b, 0) / n;
  } else {
    weightedMean = accuracies.reduce((a, b) => a + b, 0) / n;
  }

  const combined = (weightedMean + harmonicMean) / 2;
  return Math.round(Math.max(0, Math.min(100, combined)) * 10) / 10;
}

/**
 * Estimate Chess.com-style Projected Game Rating (Performance Elo) from accuracy and optional game ratings.
 */
export function computeProjectedRating(params: {
  accuracy: number;
  playerRating?: number;
  opponentRating?: number;
  result?: 'win' | 'loss' | 'draw';
}): number {
  const acc = Math.max(0, Math.min(100, params.accuracy));
  // Smooth curve mapping 45%->400, 65%->900, 75%->1300, 83%->1700, 90%->2100, 96%->2500, 99%->2750
  const accBaseline = Math.max(150, Math.min(2900, 150 + 2650 * Math.pow(acc / 100, 3.15)));

  const hasRatings =
    (params.playerRating && params.playerRating > 0) ||
    (params.opponentRating && params.opponentRating > 0);

  let raw: number;
  if (hasRatings) {
    const opp = params.opponentRating && params.opponentRating > 0 ? params.opponentRating : params.playerRating!;
    const self = params.playerRating && params.playerRating > 0 ? params.playerRating : opp;
    const poolAnchor = (self + opp) / 2;
    const resultAdj = params.result === 'win' ? 60 : params.result === 'loss' ? -60 : 0;
    // Blend pool anchor (45%) with intrinsic accuracy performance (55%)
    raw = poolAnchor * 0.45 + accBaseline * 0.55 + resultAdj;
  } else {
    raw = accBaseline;
  }

  const clamped = Math.max(100, Math.min(3200, raw));
  return Math.round(clamped / 50) * 50;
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

  // Spot forced mates appropriate for strength level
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
