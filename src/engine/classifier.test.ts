import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import { classifyMove, computeAccuracyPercent, scoreToWinPercent, selectMoveForSkill } from './classifier.js';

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
