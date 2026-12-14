import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import {
  classifyMove,
  computeAccuracyPercent,
  computeProjectedRating,
  scoreToWinPercent,
  selectMoveForSkill,
} from './classifier.js';

describe('scoreToWinPercent', () => {
  it('returns 50% at 0 cp', () => {
    expect(scoreToWinPercent({ type: 'cp', value: 0 })).toBe(50);
  });

  it('returns 100% for positive mate and 0% for negative mate', () => {
    expect(scoreToWinPercent({ type: 'mate', value: 3 })).toBe(100);
    expect(scoreToWinPercent({ type: 'mate', value: -2 })).toBe(0);
  });
});

describe('classifyMove', () => {
  it('marks opening book moves as book', () => {
    const c = new Chess();
    const fenBefore = c.fen();
    c.move('e4');
    const fenAfter = c.fen();

    const result = classifyMove({
      fenBefore,
      fenAfter,
      playedUci: 'e2e4',
      playedSan: 'e4',
      isBook: true,
      linesBefore: [
        { multipv: 1, score: { type: 'cp', value: 25 }, winPercentWhite: 52.3, evalDisplay: '+0.25', pvUci: ['e2e4'], pvSan: ['e4'] },
      ],
      linesAfter: [
        { multipv: 1, score: { type: 'cp', value: 25 }, winPercentWhite: 52.3, evalDisplay: '+0.25', pvUci: ['e7e5'], pvSan: ['e5'] },
      ],
    });

    expect(result.classification).toBe('book');
  });

  it('marks huge win% drops as blunder and reports best move', () => {
    const c = new Chess();
    c.move('e4');
    c.move('e5');
    c.move('Qh5');
    const fenBefore = c.fen();
    c.move('g6'); // allows Qxe5+ winning rook? Wait, let's test pure eval drop
    const fenAfter = c.fen();

    const result = classifyMove({
      fenBefore,
      fenAfter,
      playedUci: 'g7g6',
      playedSan: 'g6',
      linesBefore: [
        { multipv: 1, score: { type: 'cp', value: 20 }, winPercentWhite: 51.8, evalDisplay: '+0.20', pvUci: ['b8c6'], pvSan: ['Nc6'] },
      ],
      linesAfter: [
        { multipv: 1, score: { type: 'cp', value: 450 }, winPercentWhite: 83.9, evalDisplay: '+4.50', pvUci: ['h5e5'], pvSan: ['Qxe5+'] },
      ],
    });

    expect(result.classification).toBe('blunder');
    expect(result.bestMoveSan).toBe('Nc6');
    expect(result.bestMoveUci).toBe('b8c6');
  });

  it('does NOT mark defended moves or normal trades as brilliant', () => {
    // 1. e4 e5 2. Nf3 Nc6 3. Bc4 Nf6 4. Nc3 Bc5 5. O-O (Bishop on c4 is not sacrificed, nor is anything hanging)
    const c = new Chess();
    c.move('e4');
    c.move('e5');
    c.move('Nf3');
    c.move('Nc6');
    c.move('Bc4');
    c.move('Nf6');
    c.move('d3');
    c.move('Na5'); // attacks Bc4, which is defended by b2? Wait, b2->b3 isn't played, let's play Bb3 or test defended knight on f3
    const c2 = new Chess();
    c2.move('e4');
    c2.move('e5');
    c2.move('Nf3');
    c2.move('Nc6');
    c2.move('Bb5');
    c2.move('a6');
    const fenBefore = c2.fen();
    c2.move('Bxc6'); // simple trade, NOT a brilliant sacrifice
    const fenAfter = c2.fen();

    const tradeResult = classifyMove({
      fenBefore,
      fenAfter,
      playedUci: 'b5c6',
      playedSan: 'Bxc6',
      linesBefore: [
        { multipv: 1, score: { type: 'cp', value: 25 }, winPercentWhite: 52.3, evalDisplay: '+0.25', pvUci: ['b5c6'], pvSan: ['Bxc6'] },
      ],
      linesAfter: [
        { multipv: 1, score: { type: 'cp', value: 25 }, winPercentWhite: 52.3, evalDisplay: '+0.25', pvUci: ['d7c6'], pvSan: ['dxc6'] },
      ],
    });
    expect(tradeResult.classification).toBe('best');
    expect(tradeResult.winPercentLoss).toBe(0);
  });

  it('marks genuine winning sacrifices as brilliant', () => {
    // Fried Liver / Nxf7 sacrifice: 1. e4 e5 2. Nf3 Nc6 3. Bc4 Nf6 4. Ng5 d5 5. exd5 Nxd5 6. Nxf7
    const c = new Chess();
    c.move('e4');
    c.move('e5');
    c.move('Nf3');
    c.move('Nc6');
    c.move('Bc4');
    c.move('Nf6');
    c.move('Ng5');
    c.move('d5');
    c.move('exd5');
    c.move('Nxd5');
    const fenBefore = c.fen();
    c.move('Nxf7');
    const fenAfter = c.fen();

    const result = classifyMove({
      fenBefore,
      fenAfter,
      playedUci: 'g5f7',
      playedSan: 'Nxf7',
      linesBefore: [
        { multipv: 1, score: { type: 'cp', value: 180 }, winPercentWhite: 65.9, evalDisplay: '+1.80', pvUci: ['g5f7'], pvSan: ['Nxf7'] },
      ],
      linesAfter: [
        { multipv: 1, score: { type: 'cp', value: 185 }, winPercentWhite: 66.3, evalDisplay: '+1.85', pvUci: ['e8f7'], pvSan: ['Kxf7'] },
      ],
    });

    expect(result.classification).toBe('brilliant');
  });

  it('gives zero winPercentLoss when playing the #1 engine move despite horizon eval noise', () => {
    const c = new Chess();
    c.move('e4');
    const fenBefore = c.fen();
    c.move('e5');
    const fenAfter = c.fen();

    const result = classifyMove({
      fenBefore,
      fenAfter,
      playedUci: 'e7e5',
      playedSan: 'e5',
      linesBefore: [
        { multipv: 1, score: { type: 'cp', value: 20 }, winPercentWhite: 51.8, evalDisplay: '+0.20', pvUci: ['e7e5'], pvSan: ['e5'] },
      ],
      linesAfter: [
        // Horizon noise drops Black's win% slightly even though e5 was #1 choice
        { multipv: 1, score: { type: 'cp', value: 45 }, winPercentWhite: 54.1, evalDisplay: '+0.45', pvUci: ['g1f3'], pvSan: ['Nf3'] },
      ],
    });

    expect(result.classification).toBe('best');
    expect(result.winPercentLoss).toBe(0);
  });
});

describe('computeProjectedRating', () => {
  it('computes higher projected rating for higher accuracy and stronger opponents', () => {
    const low = computeProjectedRating({ accuracy: 60, playerRating: 1200, opponentRating: 1200, result: 'loss' });
    const high = computeProjectedRating({ accuracy: 92, playerRating: 1200, opponentRating: 1200, result: 'win' });
    expect(high).toBeGreaterThan(low);
    expect(high).toBeGreaterThanOrEqual(1600);
  });
});

describe('computeAccuracyPercent', () => {
  it('returns 100 for zero losses', () => {
    expect(computeAccuracyPercent([0, 0, 0])).toBe(100);
  });

  it('drops accuracy when losses increase', () => {
    const good = computeAccuracyPercent([1, 2, 0.5]);
    const bad = computeAccuracyPercent([15, 25, 30]);
    expect(good).toBeGreaterThan(85);
    expect(bad).toBeLessThan(50);
  });
});

describe('selectMoveForSkill', () => {
  it('picks top move at grandmaster skill and always takes forced mate', () => {
    const lines = [
      { multipv: 1, score: { type: 'mate' as const, value: 2 }, winPercentWhite: 100, evalDisplay: '+M2', pvUci: ['d8h4'], pvSan: ['Qh4'] },
      { multipv: 2, score: { type: 'cp' as const, value: 50 }, winPercentWhite: 55, evalDisplay: '+0.50', pvUci: ['g8f6'], pvSan: ['Nf6'] },
    ];
    expect(selectMoveForSkill(lines, 'w', 1, () => 0.99)).toBe('d8h4');
    expect(selectMoveForSkill(lines, 'w', 20, () => 0.99)).toBe('d8h4');
  });

  it('avoids big blunders and picks safe alternative moves at lower skill', () => {
    const lines = [
      { multipv: 1, score: { type: 'cp' as const, value: 40 }, winPercentWhite: 53.7, evalDisplay: '+0.40', pvUci: ['e2e4'], pvSan: ['e4'] },
      { multipv: 2, score: { type: 'cp' as const, value: 10 }, winPercentWhite: 50.9, evalDisplay: '+0.10', pvUci: ['d2d4'], pvSan: ['d4'] },
      { multipv: 3, score: { type: 'cp' as const, value: -600 }, winPercentWhite: 10.0, evalDisplay: '-6.00', pvUci: ['f2f3'], pvSan: ['f3'] },
    ];
    const picked = selectMoveForSkill(lines, 'w', 4, () => 0.85);
    expect(picked).toBe('d2d4');
  });

  it('targets imperfect non-best moves for Beginner (~60% accuracy) while avoiding blunders', () => {
    const lines = [
      { multipv: 1, score: { type: 'cp' as const, value: 120 }, winPercentWhite: 60.9, evalDisplay: '+1.20', pvUci: ['e2e4'], pvSan: ['e4'] },
      { multipv: 2, score: { type: 'cp' as const, value: 115 }, winPercentWhite: 60.5, evalDisplay: '+1.15', pvUci: ['d2d4'], pvSan: ['d4'] },
      { multipv: 3, score: { type: 'cp' as const, value: 20 }, winPercentWhite: 51.8, evalDisplay: '+0.20', pvUci: ['g1f3'], pvSan: ['Nf3'] },
      { multipv: 4, score: { type: 'cp' as const, value: 0 }, winPercentWhite: 50.0, evalDisplay: '0.00', pvUci: ['c2c4'], pvSan: ['c4'] },
      { multipv: 5, score: { type: 'cp' as const, value: -700 }, winPercentWhite: 7.0, evalDisplay: '-7.00', pvUci: ['f2f4'], pvSan: ['f4'] },
    ];
    // At skillLevel=1 with rng=0.5 (> 0.10 bestProb), Beginner should choose g1f3/c2c4 near targetLoss ~10.5 rather than #1 or blunder f2f4
    const picked = selectMoveForSkill(lines, 'w', 1, () => 0.5);
    expect(['g1f3', 'c2c4']).toContain(picked);
  });
});
