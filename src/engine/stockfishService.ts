import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Chess } from 'chess.js';
import {
  classifyMove,
  computeAccuracyPercent,
  computeProjectedRating,
  formatScoreDisplay,
  getTotalMinorMajorMaterial,
  scoreToWinPercent,
  selectMoveForSkill,
  type EngineLine,
  type EngineScore,
  type MoveClassification,
  type MoveEvalResult,
} from './classifier.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface PositionAnalysis {
  fen: string;
  depth: number;
  bestMoveUci: string;
  bestMoveSan: string;
  evalDisplay: string;
  winPercentWhite: number;
  lines: EngineLine[];
  isGameOver: boolean;
}

export interface GameReviewMove extends MoveEvalResult {
  ply: number;
  moveNumber: number;
  color: 'w' | 'b';
  fenBefore: string;
  fenAfter: string;
}

export type GamePhaseGrade = 'brilliant' | 'great' | 'best' | 'good' | 'inaccuracy' | 'mistake' | 'blunder';

export interface PhasePerformance {
  present: boolean;
  startPly?: number;
  endPly?: number;
  whiteAccuracy?: number;
  blackAccuracy?: number;
  whiteGrade?: GamePhaseGrade;
  blackGrade?: GamePhaseGrade;
}

export interface GameReviewResult {
  moves: Array<
    GameReviewMove & {
      phase: 'opening' | 'middlegame' | 'endgame';
    }
  >;
  whiteAccuracy: number;
  blackAccuracy: number;
  projectedRating: {
    white: number;
    black: number;
  };
  phases: {
    opening: PhasePerformance;
    middlegame: PhasePerformance;
    endgame: PhasePerformance;
  };
  summary: {
    white: Record<string, number>;
    black: Record<string, number>;
  };
}

function resolveStockfishBinary(): string {
  if (process.env.STOCKFISH_PATH && fs.existsSync(process.env.STOCKFISH_PATH)) {
    return process.env.STOCKFISH_PATH;
  }

  const candidates = [
    path.resolve(__dirname, '../../bin/stockfish/stockfish/stockfish-windows-x86-64-universal.exe'),
    path.resolve(__dirname, '../../bin/stockfish/stockfish-windows-x86-64-universal.exe'),
    path.resolve(process.cwd(), 'bin/stockfish/stockfish/stockfish-windows-x86-64-universal.exe'),
    path.resolve(process.cwd(), 'server/bin/stockfish/stockfish/stockfish-windows-x86-64-universal.exe'),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'stockfish';
}

function pvUciToSan(fen: string, pvUci: string[]): string[] {
  const chess = new Chess(fen);
  const sans: string[] = [];
  for (const uci of pvUci) {
    if (uci.length < 4) break;
    const from = uci.slice(0, 2);
    const to = uci.slice(2, 4);
    const promotion = uci.length > 4 ? uci[4] : undefined;
    try {
      const m = chess.move({ from, to, promotion });
      if (!m) break;
      sans.push(m.san);
    } catch {
      break;
    }
  }
  return sans;
}

class StockfishService {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private ready = false;
  private initPromise: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private lineListeners: Set<(line: string) => void> = new Set();
  private buffer = '';
  public readonly binaryPath: string;

  constructor() {
    this.binaryPath = resolveStockfishBinary();
  }

  private async ensureRunning(): Promise<void> {
    if (this.proc && this.ready) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = new Promise<void>((resolve, reject) => {
      const proc = spawn(this.binaryPath, [], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.proc = proc;
      this.ready = false;
      this.buffer = '';

      const onError = (err: Error) => {
        this.proc = null;
        this.ready = false;
        this.initPromise = null;
        reject(new Error(`Failed to start Stockfish at "${this.binaryPath}": ${err.message}`));
      };

      proc.once('error', onError);

      proc.on('exit', () => {
        this.proc = null;
        this.ready = false;
        this.initPromise = null;
      });

      proc.stdout.on('data', (chunk: Buffer) => {
        this.buffer += chunk.toString('utf8');
        const lines = this.buffer.split(/\r?\n/);
        this.buffer = lines.pop() ?? '';
        for (const raw of lines) {
          const line = raw.trim();
          if (!line) continue;
          for (const listener of this.lineListeners) {
            listener(line);
          }
        }
      });

      const waitInit = (line: string) => {
        if (line === 'uciok') {
          this.send('setoption name Threads value 2');
          this.send('setoption name Hash value 64');
          this.send('isready');
        } else if (line === 'readyok') {
          this.lineListeners.delete(waitInit);
          proc.off('error', onError);
          this.ready = true;
          this.initPromise = null;
          resolve();
        }
      };

      this.lineListeners.add(waitInit);
      this.send('uci');
    });

    return this.initPromise;
  }

  private send(cmd: string): void {
    if (!this.proc || !this.proc.stdin.writable) {
      throw new Error('Stockfish process is not writable');
    }
    this.proc.stdin.write(`${cmd}\n`);
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  public isAvailable(): boolean {
    return fs.existsSync(this.binaryPath) || this.binaryPath === 'stockfish';
  }

  public async warmup(): Promise<boolean> {
    try {
      await this.ensureRunning();
      return true;
    } catch {
      return false;
    }
  }

  public async analyzePosition(
    fen: string,
    opts?: { depth?: number; multiPV?: number; movetimeMs?: number },
  ): Promise<PositionAnalysis> {
    const chess = new Chess(fen);
    if (chess.isGameOver()) {
      const isMate = chess.isCheckmate();
      const score: EngineScore = isMate
        ? { type: 'mate', value: chess.turn() === 'w' ? -0 : 0 }
        : { type: 'cp', value: 0 };
      const winPercentWhite = isMate ? (chess.turn() === 'w' ? 0 : 100) : 50;
      const evalDisplay = isMate ? (chess.turn() === 'w' ? '-M0' : '+M0') : '0.00';
      return {
        fen,
        depth: 0,
        bestMoveUci: '',
        bestMoveSan: '',
        evalDisplay,
        winPercentWhite,
        lines: [
          {
            multipv: 1,
            score,
            winPercentWhite,
            evalDisplay,
            pvUci: [],
            pvSan: [],
          },
        ],
        isGameOver: true,
      };
    }

    const depth = Math.max(6, Math.min(22, opts?.depth ?? 15));
    const multiPV = Math.max(1, Math.min(5, opts?.multiPV ?? 3));

    return this.enqueue(async () => {
      await this.ensureRunning();
      const turn = chess.turn();
      const pvMap = new Map<number, EngineLine>();
      let highestDepth = 0;

      return new Promise<PositionAnalysis>((resolve, reject) => {
        const timeout = setTimeout(() => {
          this.lineListeners.delete(onLine);
          try {
            this.send('stop');
          } catch {
            // ignore
          }
          reject(new Error('Stockfish analysis timed out'));
        }, 25000);

        const onLine = (line: string) => {
          if (line.startsWith('info ') && line.includes(' pv ')) {
            const depthMatch = line.match(/\bdepth (\d+)/);
            const multipvMatch = line.match(/\bmultipv (\d+)/);
            const scoreMatch = line.match(/\bscore (cp|mate) (-?\d+)/);
            const pvMatch = line.match(/\bpv (.+)$/);
            // Ignore upperbound/lowerbound partial lines when exact scores exist
            if (!scoreMatch || !pvMatch) return;
            if (line.includes('upperbound') || line.includes('lowerbound')) return;

            const d = depthMatch ? Number(depthMatch[1]) : 0;
            highestDepth = Math.max(highestDepth, d);
            const mpv = multipvMatch ? Number(multipvMatch[1]) : 1;
            const rawType = scoreMatch[1] as 'cp' | 'mate';
            const rawValue = Number(scoreMatch[2]);
            // Convert side-to-move score to White's perspective
            const whiteValue = turn === 'b' ? -rawValue : rawValue;
            const score: EngineScore = { type: rawType, value: whiteValue };
            const pvUci = pvMatch[1].trim().split(/\s+/);
            const pvSan = pvUciToSan(fen, pvUci);

            pvMap.set(mpv, {
              multipv: mpv,
              score,
              winPercentWhite: scoreToWinPercent(score),
              evalDisplay: formatScoreDisplay(score),
              pvUci,
              pvSan,
            });
          } else if (line.startsWith('bestmove ')) {
            clearTimeout(timeout);
            this.lineListeners.delete(onLine);
            const parts = line.split(/\s+/);
            const bestMoveUci = parts[1] && parts[1] !== '(none)' ? parts[1] : '';
            const lines = Array.from(pvMap.entries())
              .sort((a, b) => a[0] - b[0])
              .map(([, val]) => val);

            const top = lines[0];
            const bestMoveSan =
              top?.pvSan[0] ?? (bestMoveUci ? pvUciToSan(fen, [bestMoveUci])[0] ?? bestMoveUci : '');

            resolve({
              fen,
              depth: highestDepth || depth,
              bestMoveUci,
              bestMoveSan,
              evalDisplay: top?.evalDisplay ?? '0.00',
              winPercentWhite: top?.winPercentWhite ?? 50,
              lines,
              isGameOver: false,
            });
          }
        };

        this.lineListeners.add(onLine);
        this.send('setoption name Skill Level value 20');
        this.send(`setoption name MultiPV value ${multiPV}`);
        this.send(`position fen ${fen}`);
        if (opts?.movetimeMs) {
          this.send(`go movetime ${opts.movetimeMs}`);
        } else {
          this.send(`go depth ${depth}`);
        }
      });
    });
  }

  public async evaluateMove(
    fenBefore: string,
    moveInput: string,
    opts?: { depth?: number; isBook?: boolean },
  ): Promise<{ evaluation: MoveEvalResult; fenAfter: string }> {
    const chess = new Chess(fenBefore);
    let moveObj;

    if (/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(moveInput)) {
      moveObj = chess.move({
        from: moveInput.slice(0, 2),
        to: moveInput.slice(2, 4),
        promotion: moveInput[4],
      });
    } else {
      moveObj = chess.move(moveInput);
    }

    if (!moveObj) {
      throw new Error(`Illegal move "${moveInput}" for position ${fenBefore}`);
    }

    const fenAfter = chess.fen();
    const playedUci = `${moveObj.from}${moveObj.to}${moveObj.promotion ?? ''}`;
    const depth = opts?.depth ?? 14;

    const [beforeAnalysis, afterAnalysis] = await Promise.all([
      this.analyzePosition(fenBefore, { depth, multiPV: 3 }),
      this.analyzePosition(fenAfter, { depth, multiPV: 1 }),
    ]);

    const evaluation = classifyMove({
      fenBefore,
      fenAfter,
      playedUci,
      playedSan: moveObj.san,
      linesBefore: beforeAnalysis.lines,
      linesAfter: afterAnalysis.lines,
      isBook: opts?.isBook,
    });

    return { evaluation, fenAfter };
  }

  public async getEngineMove(
    fen: string,
    opts?: { skillLevel?: number; movetimeMs?: number; depth?: number },
  ): Promise<{ moveUci: string; moveSan: string; fenAfter: string }> {
    const chess = new Chess(fen);
    if (chess.isGameOver()) {
      throw new Error('Game is already over');
    }

    const skillLevel = Math.max(0, Math.min(20, opts?.skillLevel ?? 8));
    const calibratedDepth =
      opts?.depth ??
      (skillLevel >= 19 ? 14 : Math.max(5, Math.min(12, 5 + Math.floor(skillLevel * 0.45))));
    const multiPV = skillLevel >= 19 ? 1 : 14;

    const analysis = await this.analyzePosition(fen, {
      depth: calibratedDepth,
      multiPV,
      movetimeMs: opts?.movetimeMs,
    });

    const selectedUci =
      selectMoveForSkill(analysis.lines, chess.turn(), skillLevel) || analysis.bestMoveUci;

    if (!selectedUci) {
      throw new Error('No legal move returned by Stockfish');
    }

    const c = new Chess(fen);
    const m = c.move({
      from: selectedUci.slice(0, 2),
      to: selectedUci.slice(2, 4),
      promotion: selectedUci[4],
    });

    return {
      moveUci: selectedUci,
      moveSan: m.san,
      fenAfter: c.fen(),
    };
  }

  public async reviewGame(
    movesInput: string[],
    opts?: {
      depth?: number;
      startFen?: string;
      whiteRating?: number;
      blackRating?: number;
      result?: '1-0' | '0-1' | '1/2-1/2';
    },
  ): Promise<GameReviewResult> {
    const depth = Math.max(8, Math.min(16, opts?.depth ?? 13));
    const chess = new Chess(opts?.startFen);
    const fens: {
      fenBefore: string;
      fenAfter: string;
      san: string;
      uci: string;
      color: 'w' | 'b';
      ply: number;
      materialAfter: number;
    }[] = [];

    for (let i = 0; i < movesInput.length; i++) {
      const fenBefore = chess.fen();
      const raw = movesInput[i];
      const m = /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(raw)
        ? chess.move({ from: raw.slice(0, 2), to: raw.slice(2, 4), promotion: raw[4] })
        : chess.move(raw);
      if (!m) {
        throw new Error(`Invalid move at ply ${i + 1}: ${raw}`);
      }
      const fenAfter = chess.fen();
      fens.push({
        fenBefore,
        fenAfter,
        san: m.san,
        uci: `${m.from}${m.to}${m.promotion ?? ''}`,
        color: m.color,
        ply: i + 1,
        materialAfter: getTotalMinorMajorMaterial(fenAfter),
      });
    }

    // Analyze each unique position once (N + 1 analyses)
    const analyses: PositionAnalysis[] = [];
    if (fens.length > 0) {
      analyses.push(await this.analyzePosition(fens[0].fenBefore, { depth, multiPV: 3 }));
      for (const item of fens) {
        analyses.push(await this.analyzePosition(item.fenAfter, { depth, multiPV: 3 }));
      }
    }

    const reviewMoves: Array<GameReviewMove & { phase: 'opening' | 'middlegame' | 'endgame' }> = [];
    const whiteLosses: number[] = [];
    const blackLosses: number[] = [];
    const whiteWinsBefore: number[] = [];
    const blackWinsBefore: number[] = [];

    const emptyCounts = (): Record<MoveClassification, number> => ({
      book: 0,
      brilliant: 0,
      great: 0,
      best: 0,
      excellent: 0,
      good: 0,
      inaccuracy: 0,
      mistake: 0,
      blunder: 0,
    });
    const summary = {
      white: emptyCounts() as Record<string, number>,
      black: emptyCounts() as Record<string, number>,
    };

    const gradeFromPhase = (acc: number, blunders: number, mistakes: number): GamePhaseGrade => {
      if (blunders >= 2 || acc < 50) return 'blunder';
      if (blunders >= 1 || mistakes >= 2 || acc < 66) return 'mistake';
      if (mistakes >= 1 || acc < 78) return 'inaccuracy';
      if (acc >= 96) return 'great';
      if (acc >= 89) return 'best';
      return 'good';
    };

    let enteredEndgame = false;
    let enteredMiddlegame = false;

    for (let i = 0; i < fens.length; i++) {
      const step = fens[i];
      const before = analyses[i];
      const after = analyses[i + 1];

      const whiteWinBefore = before.winPercentWhite;
      const whiteWinAfter = after.winPercentWhite;
      const moverWinBefore = step.color === 'w' ? whiteWinBefore : 100 - whiteWinBefore;
      const moverWinAfter = step.color === 'w' ? whiteWinAfter : 100 - whiteWinAfter;
      const approxLoss = Math.max(0, moverWinBefore - moverWinAfter);

      // Recognize early opening theory book moves cleanly (<= 8 plies, balanced position, tiny win loss)
      const isBook =
        i < 8 &&
        !enteredMiddlegame &&
        after.winPercentWhite >= 42 &&
        after.winPercentWhite <= 58 &&
        (before.lines[0]?.pvUci[0] === step.uci || approxLoss <= 1.2);

      const classified = classifyMove({
        fenBefore: step.fenBefore,
        fenAfter: step.fenAfter,
        playedUci: step.uci,
        playedSan: step.san,
        linesBefore: before.lines,
        linesAfter: after.lines,
        isBook,
      });

      if (!enteredEndgame && step.materialAfter <= 26) {
        enteredEndgame = true;
      }
      if (!enteredMiddlegame && (step.ply > 16 || step.materialAfter <= 52)) {
        enteredMiddlegame = true;
      }
      const phase: 'opening' | 'middlegame' | 'endgame' = enteredEndgame
        ? 'endgame'
        : enteredMiddlegame
          ? 'middlegame'
          : 'opening';

      const sideKey = step.color === 'w' ? 'white' : 'black';
      summary[sideKey][classified.classification] = (summary[sideKey][classified.classification] ?? 0) + 1;

      if (step.color === 'w') {
        whiteLosses.push(classified.winPercentLoss);
        whiteWinsBefore.push(moverWinBefore);
      } else {
        blackLosses.push(classified.winPercentLoss);
        blackWinsBefore.push(moverWinBefore);
      }

      reviewMoves.push({
        ...classified,
        ply: step.ply,
        moveNumber: Math.ceil(step.ply / 2),
        color: step.color,
        fenBefore: step.fenBefore,
        fenAfter: step.fenAfter,
        phase,
      });
    }

    const whiteAccuracy = computeAccuracyPercent(whiteLosses, whiteWinsBefore);
    const blackAccuracy = computeAccuracyPercent(blackLosses, blackWinsBefore);

    const buildPhaseStats = (phaseName: 'opening' | 'middlegame' | 'endgame'): PhasePerformance => {
      const pMoves = reviewMoves.filter((m) => m.phase === phaseName);
      if (pMoves.length === 0) return { present: false };

      const wMoves = pMoves.filter((m) => m.color === 'w');
      const bMoves = pMoves.filter((m) => m.color === 'b');
      const wAcc = computeAccuracyPercent(
        wMoves.map((m) => m.winPercentLoss),
        wMoves.map((m) => m.winPercentBefore),
      );
      const bAcc = computeAccuracyPercent(
        bMoves.map((m) => m.winPercentLoss),
        bMoves.map((m) => 100 - m.winPercentBefore),
      );
      const wBlunders = wMoves.filter((m) => m.classification === 'blunder').length;
      const wMistakes = wMoves.filter((m) => m.classification === 'mistake').length;
      const bBlunders = bMoves.filter((m) => m.classification === 'blunder').length;
      const bMistakes = bMoves.filter((m) => m.classification === 'mistake').length;

      return {
        present: true,
        startPly: pMoves[0].ply,
        endPly: pMoves[pMoves.length - 1].ply,
        whiteAccuracy: wAcc,
        blackAccuracy: bAcc,
        whiteGrade: gradeFromPhase(wAcc, wBlunders, wMistakes),
        blackGrade: gradeFromPhase(bAcc, bBlunders, bMistakes),
      };
    };

    const whiteResult =
      opts?.result === '1-0' ? 'win' : opts?.result === '0-1' ? 'loss' : opts?.result === '1/2-1/2' ? 'draw' : undefined;
    const blackResult =
      opts?.result === '0-1' ? 'win' : opts?.result === '1-0' ? 'loss' : opts?.result === '1/2-1/2' ? 'draw' : undefined;

    return {
      moves: reviewMoves,
      whiteAccuracy,
      blackAccuracy,
      projectedRating: {
        white: computeProjectedRating({
          accuracy: whiteAccuracy,
          playerRating: opts?.whiteRating,
          opponentRating: opts?.blackRating,
          result: whiteResult,
        }),
        black: computeProjectedRating({
          accuracy: blackAccuracy,
          playerRating: opts?.blackRating,
          opponentRating: opts?.whiteRating,
          result: blackResult,
        }),
      },
      phases: {
        opening: buildPhaseStats('opening'),
        middlegame: buildPhaseStats('middlegame'),
        endgame: buildPhaseStats('endgame'),
      },
      summary,
    };
  }
}

export const stockfishService = new StockfishService();
