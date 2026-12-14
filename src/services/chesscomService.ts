import crypto from 'node:crypto';
import { Chess } from 'chess.js';
import type { ChessComProfile, ChessComRatings, ImportedChessComGame } from '../storage/userStore.js';

const CHESSCOM_API_BASE = 'https://api.chess.com/pub';
const CHESSCOM_HEADERS = {
  'User-Agent': 'GambitAI-ChessCoach/1.0 (contact: support@gambitai.app)',
  Accept: 'application/json',
};

interface ChessComPlayerRaw {
  username?: string;
  name?: string;
  avatar?: string;
  title?: string;
  url?: string;
  country?: string;
  followers?: number;
}

interface ChessComStatsRaw {
  chess_rapid?: { last?: { rating?: number } };
  chess_blitz?: { last?: { rating?: number } };
  chess_bullet?: { last?: { rating?: number } };
  chess_daily?: { last?: { rating?: number } };
}

interface ChessComGameRaw {
  url?: string;
  pgn?: string;
  time_control?: string;
  end_time?: number;
  rated?: boolean;
  accuracies?: { white?: number; black?: number };
  time_class?: string;
  rules?: string;
  white?: { username?: string; rating?: number; result?: string };
  black?: { username?: string; rating?: number; result?: string };
}

export function normalizeChessComUsername(raw: string): string {
  const cleaned = raw.trim().replace(/^@/, '').toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{1,29}$/i.test(cleaned)) {
    throw new Error('Please enter a valid Chess.com username (letters, numbers, _ or -).');
  }
  return cleaned;
}

function extractCountryCode(countryUrl?: string): string | undefined {
  if (!countryUrl) return undefined;
  const seg = countryUrl.split('/').filter(Boolean).pop();
  return seg && seg.length <= 4 ? seg.toUpperCase() : undefined;
}

function parseOpeningFromHeaders(headers: Record<string, string | undefined>): {
  eco: string;
  openingName: string;
} {
  const eco = (headers.ECO ?? '').trim();
  const explicitOpening = (headers.Opening ?? '').trim();
  if (explicitOpening) {
    return { eco, openingName: explicitOpening };
  }
  const ecoUrl = (headers.ECOUrl ?? '').trim();
  if (ecoUrl) {
    const slug = ecoUrl.split('/openings/')[1] ?? ecoUrl.split('/').pop() ?? '';
    if (slug) {
      const cleaned = slug
        .split('?')[0]
        .replace(/-\d+\.\.\.?.*$/, '')
        .replace(/-\d+\..*$/, '')
        .replace(/-/g, ' ')
        .trim();
      if (cleaned) {
        return { eco, openingName: cleaned };
      }
    }
  }
  return { eco, openingName: eco ? `Opening ${eco}` : 'Standard Game' };
}

function resolveUserResult(
  userSideResult: string,
  oppSideResult: string,
): 'win' | 'loss' | 'draw' {
  const u = userSideResult.toLowerCase();
  const o = oppSideResult.toLowerCase();
  if (u === 'win') return 'win';
  if (o === 'win') return 'loss';
  if (['checkmated', 'timeout', 'resigned', 'abandoned', 'lose', 'bughousepartnerlose'].includes(u)) {
    return 'loss';
  }
  return 'draw';
}

export function parseChessComGame(
  raw: ChessComGameRaw,
  connectedUsername: string,
  archiveUrl: string,
): ImportedChessComGame | null {
  if (raw.rules && raw.rules !== 'chess') {
    return null;
  }
  if (!raw.pgn || !raw.white?.username || !raw.black?.username) {
    return null;
  }

  const chess = new Chess();
  try {
    chess.loadPgn(raw.pgn);
  } catch {
    return null;
  }

  // Skip games with custom starting FEN (e.g. thematic tournaments or Chess960)
  const headers = chess.getHeaders();
  if (headers.SetUp === '1' && headers.FEN) {
    return null;
  }

  const movesSan = chess.history();
  if (movesSan.length === 0) {
    return null;
  }

  const whiteUsername = raw.white.username;
  const blackUsername = raw.black.username;
  const userColor: 'w' | 'b' =
    blackUsername.toLowerCase() === connectedUsername.toLowerCase() ? 'b' : 'w';

  const whiteResult = raw.white.result ?? '';
  const blackResult = raw.black.result ?? '';
  const userResult =
    userColor === 'w'
      ? resolveUserResult(whiteResult, blackResult)
      : resolveUserResult(blackResult, whiteResult);

  const { eco, openingName } = parseOpeningFromHeaders(headers);
  const url = raw.url || '';
  const urlMatch = url.match(/\/game\/([a-z]+)\/(\d+)/i);
  const id = urlMatch
    ? `cc_${urlMatch[1]}_${urlMatch[2]}`
    : `cc_${crypto.createHash('sha1').update(`${url}:${raw.end_time ?? 0}:${movesSan.slice(0, 6).join(',')}`).digest('hex').slice(0, 14)}`;

  return {
    id,
    url,
    archiveUrl,
    endTime: Number(raw.end_time) || Math.floor(Date.now() / 1000),
    rated: Boolean(raw.rated),
    timeClass: raw.time_class || 'rapid',
    timeControl: raw.time_control || '',
    eco,
    openingName,
    pgn: raw.pgn,
    movesSan,
    totalMoves: Math.ceil(movesSan.length / 2),
    white: {
      username: whiteUsername,
      rating: Number(raw.white.rating) || 0,
      result: whiteResult,
    },
    black: {
      username: blackUsername,
      rating: Number(raw.black.rating) || 0,
      result: blackResult,
    },
    userColor,
    userResult,
    chesscomAccuracies: raw.accuracies
      ? {
          white: typeof raw.accuracies.white === 'number' ? raw.accuracies.white : undefined,
          black: typeof raw.accuracies.black === 'number' ? raw.accuracies.black : undefined,
        }
      : undefined,
  };
}

async function fetchJson<T>(url: string): Promise<{ status: number; data: T | null }> {
  const res = await fetch(url, { headers: CHESSCOM_HEADERS });
  if (res.status === 404) {
    return { status: 404, data: null };
  }
  if (!res.ok) {
    throw new Error(`Chess.com API returned HTTP ${res.status}`);
  }
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

export async function fetchChessComProfile(rawUsername: string): Promise<ChessComProfile> {
  const username = normalizeChessComUsername(rawUsername);
  const playerRes = await fetchJson<ChessComPlayerRaw>(
    `${CHESSCOM_API_BASE}/player/${encodeURIComponent(username)}`,
  );
  if (playerRes.status === 404 || !playerRes.data) {
    throw new Error(`Chess.com player "${username}" was not found.`);
  }

  let ratings: ChessComRatings = {};
  try {
    const statsRes = await fetchJson<ChessComStatsRaw>(
      `${CHESSCOM_API_BASE}/player/${encodeURIComponent(username)}/stats`,
    );
    if (statsRes.data) {
      ratings = {
        rapid: statsRes.data.chess_rapid?.last?.rating,
        blitz: statsRes.data.chess_blitz?.last?.rating,
        bullet: statsRes.data.chess_bullet?.last?.rating,
        daily: statsRes.data.chess_daily?.last?.rating,
      };
    }
  } catch {
    // stats endpoint is optional if profile succeeds
  }

  const p = playerRes.data;
  return {
    username: (p.username || username).toLowerCase(),
    displayName: p.name?.trim() || p.username || username,
    avatarUrl: p.avatar,
    title: p.title,
    url: p.url || `https://www.chess.com/member/${username}`,
    countryCode: extractCountryCode(p.country),
    followers: typeof p.followers === 'number' ? p.followers : undefined,
    ratings,
    connectedAt: Date.now(),
  };
}

export async function fetchChessComGames(
  username: string,
  opts?: { archiveUrl?: string; limit?: number },
): Promise<{ games: ImportedChessComGame[]; archives: string[] }> {
  const normalized = normalizeChessComUsername(username);
  const limit = Math.max(1, Math.min(opts?.limit ?? 25, 60));

  const archivesRes = await fetchJson<{ archives?: string[] }>(
    `${CHESSCOM_API_BASE}/player/${encodeURIComponent(normalized)}/games/archives`,
  );
  if (archivesRes.status === 404 || !archivesRes.data) {
    throw new Error(`No game archives found for "${normalized}".`);
  }

  const archives = Array.isArray(archivesRes.data.archives)
    ? [...archivesRes.data.archives].reverse()
    : [];

  if (archives.length === 0) {
    return { games: [], archives: [] };
  }

  const targetArchives = opts?.archiveUrl
    ? [opts.archiveUrl]
    : archives.slice(0, 2);

  const collected: ImportedChessComGame[] = [];

  for (const archiveUrl of targetArchives) {
    if (!archiveUrl.startsWith('https://api.chess.com/pub/')) {
      throw new Error('Invalid Chess.com archive URL.');
    }
    const gamesRes = await fetchJson<{ games?: ChessComGameRaw[] }>(archiveUrl);
    const rawGames = Array.isArray(gamesRes.data?.games) ? [...gamesRes.data.games].reverse() : [];
    for (const rawGame of rawGames) {
      const parsed = parseChessComGame(rawGame, normalized, archiveUrl);
      if (parsed) {
        collected.push(parsed);
      }
      if (collected.length >= limit) break;
    }
    if (collected.length >= limit) break;
  }

  collected.sort((a, b) => b.endTime - a.endTime);
  return { games: collected.slice(0, limit), archives };
}
