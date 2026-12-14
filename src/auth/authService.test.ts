import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildGoogleOAuthUrl,
  hashPassword,
  isAllowedRedirectUri,
  signAuthToken,
  verifyAuthToken,
  verifyPassword,
} from './authService.js';
import { UserStore, type UserRecord } from '../storage/userStore.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('authService', () => {
  it('hashes and verifies passwords with scrypt', () => {
    const hash = hashPassword('StrongPass123!');
    expect(hash).toContain(':');
    expect(verifyPassword('StrongPass123!', hash)).toBe(true);
    expect(verifyPassword('WrongPass', hash)).toBe(false);
  });

  it('signs and verifies HS256 JWT tokens', () => {
    const user: UserRecord = {
      id: 'usr_test_1',
      email: 'player@example.com',
      name: 'Test Player',
      authProvider: 'email',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const token = signAuthToken(user);
    const verified = verifyAuthToken(token);
    expect(verified).not.toBeNull();
    expect(verified?.sub).toBe('usr_test_1');
    expect(verified?.email).toBe('player@example.com');

    // Tampered token must fail
    const parts = token.split('.');
    const tampered = `${parts[0]}.${parts[1]}.invalid_sig`;
    expect(verifyAuthToken(tampered)).toBeNull();
  });

  it('persists users and imported games in UserStore', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chess-store-'));
    tempDirs.push(tmpDir);
    const storePath = path.join(tmpDir, 'store.json');
    const store = new UserStore(storePath);

    await store.createUser({
      id: 'usr_1',
      email: 'gm@example.com',
      name: 'GM User',
      authProvider: 'email',
      passwordHash: hashPassword('secret123'),
      createdAt: 1000,
      updatedAt: 1000,
    });

    const found = await store.findUserByEmail('GM@EXAMPLE.COM');
    expect(found?.id).toBe('usr_1');

    await store.upsertUserGames(
      'usr_1',
      [
        {
          id: 'cc_live_999',
          url: 'https://www.chess.com/game/live/999',
          archiveUrl: 'https://api.chess.com/pub/player/gm/games/2026/12',
          endTime: 1700000000,
          rated: true,
          timeClass: 'rapid',
          timeControl: '600',
          eco: 'C50',
          openingName: 'Italian Game',
          pgn: '1. e4 e5 2. Nf3 Nc6 3. Bc4',
          movesSan: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4'],
          totalMoves: 3,
          white: { username: 'gm', rating: 1850, result: 'win' },
          black: { username: 'opp', rating: 1840, result: 'resigned' },
          userColor: 'w',
          userResult: 'win',
        },
      ],
      ['https://api.chess.com/pub/player/gm/games/2026/12'],
    );

    await store.saveGameReviewSummary('usr_1', 'cc_live_999', {
      whiteAccuracy: 91.4,
      blackAccuracy: 83.2,
      analyzedAt: 2000,
      blunderCount: 0,
      mistakeCount: 1,
      inaccuracyCount: 2,
      brilliantCount: 1,
    });

    const reloaded = new UserStore(storePath);
    const { games } = await reloaded.getUserGames('usr_1');
    expect(games).toHaveLength(1);
    expect(games[0].savedReview?.whiteAccuracy).toBe(91.4);
  });

  it('validates allowed redirect URIs and builds Google OAuth URLs', () => {
    const allowed = ['https://chessbyvarma.vercel.app', 'http://localhost:5173'];
    expect(isAllowedRedirectUri('https://chessbyvarma.vercel.app/login', allowed)).toBe(true);
    expect(isAllowedRedirectUri('http://localhost:5173/login', allowed)).toBe(true);
    expect(isAllowedRedirectUri('https://evil.example.com/login', allowed)).toBe(false);
    expect(isAllowedRedirectUri('javascript:alert(1)', allowed)).toBe(false);

    const prevClientId = process.env.GOOGLE_CLIENT_ID;
    process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
    try {
      const oauthUrl = new URL(
        buildGoogleOAuthUrl({
          redirectUri: 'https://chessbyvarma.vercel.app/login',
          state: 'csrf-state-123',
        }),
      );
      expect(oauthUrl.origin).toBe('https://accounts.google.com');
      expect(oauthUrl.searchParams.get('client_id')).toBe(
        'test-client-id.apps.googleusercontent.com',
      );
      expect(oauthUrl.searchParams.get('redirect_uri')).toBe(
        'https://chessbyvarma.vercel.app/login',
      );
      expect(oauthUrl.searchParams.get('response_type')).toBe('code');
      expect(oauthUrl.searchParams.get('state')).toBe('csrf-state-123');
    } finally {
      if (prevClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
      else process.env.GOOGLE_CLIENT_ID = prevClientId;
    }
  });
});
