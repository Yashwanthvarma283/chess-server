import { describe, expect, it } from 'vitest';
import {
  BoardNotFoundError,
  stripBase64DataUrlPrefix,
  validateAndNormalizeFen,
} from './boardScannerService.js';

describe('boardScannerService FEN validation & normalization', () => {
  it('strips data URL prefixes and whitespace from base64 strings', () => {
    expect(stripBase64DataUrlPrefix('data:image/png;base64, iVBOR w0KGgo=')).toBe('iVBORw0KGgo=');
    expect(stripBase64DataUrlPrefix('  rawBase64== \n ')).toBe('rawBase64==');
  });

  it('accepts a valid 6-field starting position FEN without warnings', () => {
    const start = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const res = validateAndNormalizeFen(start);
    expect(res.fen).toBe(start);
    expect(res.warnings).toEqual([]);
  });

  it('normalizes a 4-field FEN to 6-field FEN and records a warning', () => {
    const res = validateAndNormalizeFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3');
    expect(res.fen).toBe('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1');
    expect(res.warnings.some((w) => w.includes('4-field'))).toBe(true);
  });

  it('strips invalid castling rights when king or rook is not on starting square', () => {
    const res = validateAndNormalizeFen('4k3/8/8/8/8/8/8/4K2R w KQkq - 0 1');
    expect(res.fen).toBe('4k3/8/8/8/8/8/8/4K2R w K - 0 1');
    expect(res.warnings.some((w) => w.toLowerCase().includes('castling'))).toBe(true);
  });

  it('applies turnHint override and clears invalid en-passant square', () => {
    const res = validateAndNormalizeFen('4k3/8/8/8/4P3/8/8/4K3 w - e3 0 1', 'b');
    // After overriding to Black to move, e3 is valid for White pawn that moved e2-e4
    expect(res.fen).toBe('4k3/8/8/8/4P3/8/8/4K3 b - e3 0 1');
    expect(res.warnings.some((w) => w.includes('hint'))).toBe(true);

    // Invalid en-passant when no enemy pawn stands on e4
    const cleared = validateAndNormalizeFen('4k3/8/8/8/8/8/8/4K3 b - e3 0 1');
    expect(cleared.fen).toBe('4k3/8/8/8/8/8/8/4K3 b - - 0 1');
    expect(cleared.warnings.some((w) => w.toLowerCase().includes('en passant'))).toBe(true);
  });

  it('rejects wrong rank count or file sum with BoardNotFoundError', () => {
    expect(() => validateAndNormalizeFen('8/8/8/8/8/8/8 w - - 0 1')).toThrow(BoardNotFoundError);
    expect(() => validateAndNormalizeFen('9/8/8/8/8/8/8/4k2K w - - 0 1')).toThrow(BoardNotFoundError);
  });

  it('rejects missing or duplicate kings', () => {
    expect(() => validateAndNormalizeFen('8/8/8/8/8/8/8/4K3 w - - 0 1')).toThrow(BoardNotFoundError);
    expect(() => validateAndNormalizeFen('4k2k/8/8/8/8/8/8/4K3 w - - 0 1')).toThrow(BoardNotFoundError);
  });

  it('rejects pawns on rank 1 or rank 8', () => {
    expect(() => validateAndNormalizeFen('4k2P/8/8/8/8/8/8/4K3 w - - 0 1')).toThrow(BoardNotFoundError);
    expect(() => validateAndNormalizeFen('4k3/8/8/8/8/8/8/4K2p w - - 0 1')).toThrow(BoardNotFoundError);
  });

  it('rejects positions where the side not to move is already in check', () => {
    // Black king on e8 is attacked by White rook on e1, yet it is White to move
    expect(() => validateAndNormalizeFen('4k3/8/8/8/8/8/8/4R2K w - - 0 1')).toThrow(BoardNotFoundError);
  });
});
