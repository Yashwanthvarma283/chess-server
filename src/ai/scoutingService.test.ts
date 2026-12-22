import { describe, expect, it } from 'vitest';
import {
  InsufficientGamesError,
  compactGamesForScouting,
  generateScoutingReport,
  validateScoutingReport,
} from './scoutingService.js';
import type { ImportedChessComGame } from '../storage/userStore.js';

function makeGame(idx: number, overrides?: Partial<ImportedChessComGame>): ImportedChessComGame {
  return {
    id: `game-${idx}`,
    url: `https://chess.com/game/${idx}`,
    archiveUrl: 'https://api.chess.com/pub/player/test/games/2026/12',
    endTime: 1766000000 + idx * 3600,
    rated: true,
    timeClass: idx % 2 === 0 ? 'rapid' : 'blitz',
    timeControl: idx % 2 === 0 ? '600' : '180+2',
    eco: idx % 2 === 0 ? 'C50' : 'B10',
    openingName: idx % 2 === 0 ? 'Italian Game' : 'Caro-Kann Defense',
    pgn: '',
    movesSan: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5'],
    totalMoves: 3,
    white: { username: idx % 2 === 0 ? 'hero' : `opp${idx}`, rating: 1450, result: 'win' },
    black: { username: idx % 2 === 0 ? `opp${idx}` : 'hero', rating: 1420, result: 'resigned' },
    userColor: idx % 2 === 0 ? 'w' : 'b',
    userResult: idx % 3 === 0 ? 'loss' : idx % 3 === 1 ? 'win' : 'draw',
    ...overrides,
  };
}

describe('scoutingService', () => {
  it('compacts up to maxGames newest games with summary stats and review metrics', () => {
    const games = Array.from({ length: 45 }, (_, i) =>
      makeGame(i + 1, {
        savedReview:
          i === 44
            ? {
                whiteAccuracy: 88.4,
                blackAccuracy: 74.1,
                analyzedAt: 1766000000,
                blunderCount: 1,
                mistakeCount: 2,
                inaccuracyCount: 3,
                brilliantCount: 1,
              }
            : undefined,
      }),
    );

    const compacted = compactGamesForScouting(games, 40);
    expect(compacted.gamesIncluded).toBe(40);
    // Newest game (game-45) appears first as G1 with savedReview accuracy included
    expect(compacted.serialized).toContain('G1 |');
    expect(compacted.serialized).toContain('blunders=1');
    expect(compacted.serialized).toContain('e4 e5 Nf3 Nc6 Bc4 Bc5');
    expect(compacted.summaryLine).toContain('Total=40');
    expect(compacted.summaryLine).toContain('AsWhite=');
    expect(compacted.summaryLine).toContain('AsBlack=');
  });

  it('requires at least 3 imported games', async () => {
    await expect(generateScoutingReport([makeGame(1), makeGame(2)])).rejects.toThrow(
      InsufficientGamesError,
    );
  });

  it('validates, clamps, normalizes severity, and sorts 7-day plan', () => {
    const report = validateScoutingReport({
      headline: 'Sharp tactical player who rushes endgames.',
      overallScore: 142,
      strengths: [
        { title: 'Opening initiative', evidence: 'Strong score in Italian Game (G1, G3).' },
        { title: '' }, // filtered out
      ],
      weaknesses: [
        {
          title: 'Back-rank oversights',
          severity: 'HIGH',
          pattern: 'Delayed luft creation.',
          exampleGames: ['G4', 'G8'],
          fix: 'Ask what opponent threatens each move.',
        },
        {
          title: 'Unknown severity test',
          severity: 'critical',
          pattern: 'Testing default normalization.',
          exampleGames: [],
          fix: 'Keep it calm.',
        },
      ],
      openingStats: {
        bestAsWhite: ['Italian Game (6-1-0)'],
        worstAsWhite: 'not-an-array',
        bestAsBlack: ['Caro-Kann Defense (4-2-1)'],
        worstAsBlack: [],
      },
      timeTroubleInsight: 'Loses more blitz games under 15 seconds.',
      sevenDayPlan: [
        { day: 3, title: 'Endgame basics', focusArea: 'Rooks', drillAction: 'Practice Lucena', minutes: 999 },
        { day: 1, title: 'Blunder check', focusArea: 'Tactics', drillAction: 'Run Blunder Drills', minutes: 2 },
      ],
      recommendedOpeningLessons: ['Italian Game (Giuoco Piano & Fried Liver)', 'Caro-Kann Defense'],
    });

    expect(report.overallScore).toBe(100);
    expect(report.strengths).toHaveLength(1);
    expect(report.weaknesses[0].severity).toBe('high');
    expect(report.weaknesses[1].severity).toBe('medium');
    expect(report.openingStats.worstAsWhite).toEqual([]);
    expect(report.sevenDayPlan.map((d) => d.day)).toEqual([1, 3]);
    expect(report.sevenDayPlan[0].minutes).toBe(5);
    expect(report.sevenDayPlan[1].minutes).toBe(180);
  });
});
