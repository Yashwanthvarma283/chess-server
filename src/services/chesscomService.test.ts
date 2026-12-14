import { describe, expect, it } from 'vitest';
import { normalizeChessComUsername, parseChessComGame } from './chesscomService.js';

const SAMPLE_PGN = `[Event "Live Chess"]
[Site "Chess.com"]
[White "hikaru"]
[Black "opponent1"]
[Result "1-0"]
[ECO "C50"]
[ECOUrl "https://www.chess.com/openings/Italian-Game-2...Nc6-3.Bc4"]
[TimeControl "180+2"]

1. e4 {[%clk 0:02:59.9]} 1... e5 {[%clk 0:02:59.5]} 2. Nf3 {[%clk 0:02:58.8]} 2... Nc6 {[%clk 0:02:58.1]} 3. Bc4 {[%clk 0:02:57.9]} 1-0`;

describe('chesscomService', () => {
  it('validates and normalizes Chess.com usernames', () => {
    expect(normalizeChessComUsername('  @Hikaru  ')).toBe('hikaru');
    expect(normalizeChessComUsername('Magnus_Carlsen-1')).toBe('magnus_carlsen-1');
    expect(() => normalizeChessComUsername('a')).toThrow();
    expect(() => normalizeChessComUsername('bad user!')).toThrow();
  });

  it('parses Chess.com PGN games with clock annotations and ECOUrl', () => {
    const parsed = parseChessComGame(
      {
        url: 'https://www.chess.com/game/live/12345678',
        pgn: SAMPLE_PGN,
        time_control: '180+2',
        end_time: 1730000000,
        rated: true,
        time_class: 'blitz',
        rules: 'chess',
        white: { username: 'hikaru', rating: 3250, result: 'win' },
        black: { username: 'opponent1', rating: 3100, result: 'resigned' },
      },
      'opponent1',
      'https://api.chess.com/pub/player/opponent1/games/2026/12',
    );

    expect(parsed).not.toBeNull();
    expect(parsed?.id).toBe('cc_live_12345678');
    expect(parsed?.userColor).toBe('b');
    expect(parsed?.userResult).toBe('loss');
    expect(parsed?.eco).toBe('C50');
    expect(parsed?.openingName).toBe('Italian Game');
    expect(parsed?.movesSan).toEqual(['e4', 'e5', 'Nf3', 'Nc6', 'Bc4']);
  });

  it('skips non-standard chess variants like chess960', () => {
    const parsed = parseChessComGame(
      {
        url: 'https://www.chess.com/game/live/9999',
        pgn: SAMPLE_PGN,
        rules: 'chess960',
        white: { username: 'a', rating: 1500, result: 'win' },
        black: { username: 'b', rating: 1500, result: 'resigned' },
      },
      'a',
      'https://api.chess.com/pub/player/a/games/2026/12',
    );
    expect(parsed).toBeNull();
  });
});
