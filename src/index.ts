import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server as SocketIOServer } from 'socket.io';
import { stockfishService } from './engine/stockfishService.js';
import { streamCoachChat, type CoachMessage, type CoachPositionContext } from './ai/coachService.js';
import { getGeminiModelList } from './ai/geminiClient.js';
import {
  BoardNotFoundError,
  InvalidBoardInputError,
  scanBoardImage,
  type ScanBoardInput,
} from './ai/boardScannerService.js';
import {
  InsufficientGamesError,
  generateScoutingReport,
} from './ai/scoutingService.js';
import { generateDrillHint, validateDrillHintInput } from './ai/drillHintService.js';
import { roomManager, type TimeControl } from './multiplayer/roomManager.js';
import {
  authenticateWithGoogle,
  buildGoogleOAuthUrl,
  exchangeGoogleAuthCode,
  getConfiguredGoogleClientId,
  getConfiguredGoogleClientSecret,
  isAllowedRedirectUri,
  loginWithEmail,
  requireAuth,
  signupWithEmail,
} from './auth/authService.js';
import {
  fetchChessComGames,
  fetchChessComProfile,
} from './services/chesscomService.js';
import { toPublicUser, userStore, type SavedGameReviewSummary } from './storage/userStore.js';

const PORT = Number(process.env.PORT ?? 3001);
const CLIENT_ORIGINS = (process.env.CLIENT_ORIGIN ?? 'http://localhost:5173')
  .split(',')
  .map((o) => o.trim().replace(/\/+$/, ''))
  .filter(Boolean);
const ALLOWED_ORIGINS = Array.from(
  new Set([
    ...CLIENT_ORIGINS,
    'https://chessbyvarma.vercel.app',
    'http://localhost:5173',
    'http://127.0.0.1:5173',
  ]),
);

const app = express();
app.use(
  cors({
    origin: ALLOWED_ORIGINS,
    credentials: true,
  }),
);
const json2mb = express.json({ limit: '2mb' });
const json12mb = express.json({ limit: '12mb' });
app.use((req, res, next) => {
  // Let /api/ai/scan-board parse larger multimodal payloads via its route-specific 12mb parser
  if (req.path === '/api/ai/scan-board') {
    next();
    return;
  }
  json2mb(req, res, next);
});

app.get('/api/health', async (_req, res) => {
  const sfOk = await stockfishService.warmup();
  const models = getGeminiModelList();
  res.json({
    ok: true,
    stockfish: {
      ready: sfOk,
      binaryPath: stockfishService.binaryPath,
    },
    ai: {
      configured: Boolean(process.env.GEMINI_API_KEY),
      primaryModel: models[0] || 'gemini-helium',
      fallbackModels: models,
    },
    auth: {
      googleConfigured: Boolean(getConfiguredGoogleClientId()),
    },
  });
});

function setSessionCookie(res: express.Response, token: string): void {
  const isProd = process.env.NODE_ENV === 'production';
  res.cookie('chess_studio_token', token, {
    httpOnly: true,
    sameSite: isProd ? 'none' : 'lax',
    secure: isProd,
    maxAge: 30 * 24 * 60 * 60 * 1000,
    path: '/',
  });
}

// --- Authentication & User Account Routes ---

app.get('/api/auth/config', (_req, res) => {
  const googleClientId = getConfiguredGoogleClientId();
  res.json({
    googleClientId,
    googleOAuthCodeFlowEnabled: Boolean(googleClientId && getConfiguredGoogleClientSecret()),
  });
});

app.get('/api/auth/google/url', (req, res) => {
  try {
    const redirectUri = String(req.query.redirectUri ?? '').trim();
    const state = String(req.query.state ?? '').trim();
    if (!redirectUri || !isAllowedRedirectUri(redirectUri, ALLOWED_ORIGINS)) {
      res.status(400).json({ error: 'Invalid or disallowed redirectUri' });
      return;
    }
    if (!state) {
      res.status(400).json({ error: 'state parameter is required' });
      return;
    }
    const url = buildGoogleOAuthUrl({ redirectUri, state });
    res.json({ url });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to start Google OAuth' });
  }
});

app.post('/api/auth/google/code', async (req, res) => {
  try {
    const { code, redirectUri } = req.body as { code?: string; redirectUri?: string };
    if (!code || !redirectUri) {
      res.status(400).json({ error: 'code and redirectUri are required' });
      return;
    }
    if (!isAllowedRedirectUri(redirectUri, ALLOWED_ORIGINS)) {
      res.status(400).json({ error: 'Invalid or disallowed redirectUri' });
      return;
    }
    const result = await exchangeGoogleAuthCode({ code, redirectUri });
    setSessionCookie(res, result.token);
    res.json(result);
  } catch (err) {
    res.status(401).json({ error: err instanceof Error ? err.message : 'Google code exchange failed' });
  }
});

app.post('/api/auth/signup', async (req, res) => {
  try {
    const { name, email, password } = req.body as {
      name?: string;
      email?: string;
      password?: string;
    };
    const result = await signupWithEmail({
      name: name ?? '',
      email: email ?? '',
      password: password ?? '',
    });
    setSessionCookie(res, result.token);
    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Signup failed' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body as { email?: string; password?: string };
    const result = await loginWithEmail({
      email: email ?? '',
      password: password ?? '',
    });
    setSessionCookie(res, result.token);
    res.json(result);
  } catch (err) {
    res.status(401).json({ error: err instanceof Error ? err.message : 'Login failed' });
  }
});

app.post('/api/auth/google', async (req, res) => {
  try {
    const { credential, accessToken } = req.body as {
      credential?: string;
      accessToken?: string;
    };
    const result = await authenticateWithGoogle({ credential, accessToken });
    setSessionCookie(res, result.token);
    res.json(result);
  } catch (err) {
    res.status(401).json({ error: err instanceof Error ? err.message : 'Google authentication failed' });
  }
});

app.post('/api/auth/logout', (_req, res) => {
  res.clearCookie('chess_studio_token', { path: '/' });
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: toPublicUser(req.authUser!) });
});

app.patch('/api/auth/settings', requireAuth, async (req, res) => {
  try {
    const settings = req.body?.settings;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      res.status(400).json({ error: 'Valid settings object is required' });
      return;
    }
    const updated = await userStore.updateUser(req.authUser!.id, (curr) => ({
      ...curr,
      settings: { ...(curr.settings ?? {}), ...(settings as Record<string, unknown>) },
      updatedAt: Date.now(),
    }));
    res.json({ user: toPublicUser(updated ?? req.authUser!) });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to save settings' });
  }
});

// --- Chess.com Integration & Game Import Routes ---

app.post('/api/chesscom/connect', requireAuth, async (req, res) => {
  try {
    const { username } = req.body as { username?: string };
    if (!username?.trim()) {
      res.status(400).json({ error: 'Chess.com username is required' });
      return;
    }
    const profile = await fetchChessComProfile(username);
    const previousUsername = req.authUser!.chesscom?.username;
    if (previousUsername && previousUsername !== profile.username) {
      await userStore.clearUserGames(req.authUser!.id);
    }
    const updated = await userStore.updateUser(req.authUser!.id, (curr) => ({
      ...curr,
      chesscom: profile,
      updatedAt: Date.now(),
    }));
    res.json({
      profile,
      user: toPublicUser(updated ?? req.authUser!),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to connect Chess.com account';
    const status = msg.includes('not found') ? 404 : 400;
    res.status(status).json({ error: msg });
  }
});

app.delete('/api/chesscom/connect', requireAuth, async (req, res) => {
  await userStore.clearUserGames(req.authUser!.id);
  const updated = await userStore.updateUser(req.authUser!.id, (curr) => ({
    ...curr,
    chesscom: undefined,
    updatedAt: Date.now(),
  }));
  res.json({ user: toPublicUser(updated ?? req.authUser!) });
});

app.get('/api/chesscom/games', requireAuth, async (req, res) => {
  const { games, archives } = await userStore.getUserGames(req.authUser!.id);
  res.json({
    profile: req.authUser!.chesscom ?? null,
    games,
    archives,
  });
});

app.post('/api/chesscom/import', requireAuth, async (req, res) => {
  try {
    const chesscom = req.authUser!.chesscom;
    if (!chesscom?.username) {
      res.status(400).json({ error: 'Connect your Chess.com account in Settings first.' });
      return;
    }
    const { archiveUrl, limit } = req.body as { archiveUrl?: string; limit?: number };
    const [freshProfile, fetched] = await Promise.all([
      fetchChessComProfile(chesscom.username).catch(() => chesscom),
      fetchChessComGames(chesscom.username, { archiveUrl, limit }),
    ]);

    const mergedGames = await userStore.upsertUserGames(
      req.authUser!.id,
      fetched.games,
      fetched.archives,
    );
    const syncedProfile = {
      ...freshProfile,
      connectedAt: chesscom.connectedAt,
      lastSyncedAt: Date.now(),
    };
    const updated = await userStore.updateUser(req.authUser!.id, (curr) => ({
      ...curr,
      chesscom: syncedProfile,
      updatedAt: Date.now(),
    }));

    res.json({
      profile: syncedProfile,
      user: toPublicUser(updated ?? req.authUser!),
      games: mergedGames,
      archives: fetched.archives,
      importedCount: fetched.games.length,
    });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Failed to import games from Chess.com',
    });
  }
});

app.post('/api/chesscom/games/:gameId/save-review', requireAuth, async (req, res) => {
  try {
    const gameId = String(req.params.gameId);
    const summary = req.body as SavedGameReviewSummary;
    if (
      typeof summary?.whiteAccuracy !== 'number' ||
      typeof summary?.blackAccuracy !== 'number'
    ) {
      res.status(400).json({ error: 'Valid accuracy numbers are required' });
      return;
    }
    const updatedGame = await userStore.saveGameReviewSummary(req.authUser!.id, gameId, {
      whiteAccuracy: summary.whiteAccuracy,
      blackAccuracy: summary.blackAccuracy,
      analyzedAt: summary.analyzedAt || Date.now(),
      blunderCount: Number(summary.blunderCount) || 0,
      mistakeCount: Number(summary.mistakeCount) || 0,
      inaccuracyCount: Number(summary.inaccuracyCount) || 0,
      brilliantCount: Number(summary.brilliantCount) || 0,
    });
    if (!updatedGame) {
      res.status(404).json({ error: 'Imported game not found' });
      return;
    }
    res.json({ game: updatedGame });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to save review' });
  }
});

app.post('/api/engine/analyze', async (req, res) => {
  try {
    const { fen, depth, multiPV } = req.body as {
      fen?: string;
      depth?: number;
      multiPV?: number;
    };
    if (!fen) {
      res.status(400).json({ error: 'fen is required' });
      return;
    }
    const analysis = await stockfishService.analyzePosition(fen, { depth, multiPV });
    res.json(analysis);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Analysis failed' });
  }
});

app.post('/api/engine/evaluate-move', async (req, res) => {
  try {
    const { fenBefore, move, depth, isBook } = req.body as {
      fenBefore?: string;
      move?: string;
      depth?: number;
      isBook?: boolean;
    };
    if (!fenBefore || !move) {
      res.status(400).json({ error: 'fenBefore and move are required' });
      return;
    }
    const result = await stockfishService.evaluateMove(fenBefore, move, { depth, isBook });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Move evaluation failed' });
  }
});

app.post('/api/engine/best-move', async (req, res) => {
  try {
    const { fen, skillLevel, movetimeMs, depth } = req.body as {
      fen?: string;
      skillLevel?: number;
      movetimeMs?: number;
      depth?: number;
    };
    if (!fen) {
      res.status(400).json({ error: 'fen is required' });
      return;
    }
    const result = await stockfishService.getEngineMove(fen, { skillLevel, movetimeMs, depth });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Engine move failed' });
  }
});

app.post('/api/engine/review-game', async (req, res) => {
  try {
    const { moves, depth, startFen, whiteRating, blackRating, result } = req.body as {
      moves?: string[];
      depth?: number;
      startFen?: string;
      whiteRating?: number;
      blackRating?: number;
      result?: '1-0' | '0-1' | '1/2-1/2';
    };
    if (!Array.isArray(moves) || moves.length === 0) {
      res.status(400).json({ error: 'moves array is required' });
      return;
    }
    const review = await stockfishService.reviewGame(moves, {
      depth,
      startFen,
      whiteRating,
      blackRating,
      result,
    });
    res.json(review);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Game review failed' });
  }
});

app.post('/api/coach/chat', async (req, res) => {
  const { context, messages, isAutoMoveFeedback } = req.body as {
    context?: CoachPositionContext;
    messages?: CoachMessage[];
    isAutoMoveFeedback?: boolean;
  };

  if (!context || !Array.isArray(messages) || messages.length === 0) {
    res.status(400).json({ error: 'context and messages are required' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const sendEvent = (event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const result = await streamCoachChat(
      context,
      messages,
      (text) => sendEvent('token', { text }),
      (meta) => sendEvent('meta', meta),
      Boolean(isAutoMoveFeedback),
    );
    sendEvent('done', { model: result.modelUsed });
  } catch (err) {
    sendEvent('error', {
      error: err instanceof Error ? err.message : 'AI Coach failed',
    });
  } finally {
    res.end();
  }
});

// --- Gemini Helium AI Upgrades: Board Scanner, Scouting Report, Drill Hints ---

app.post('/api/ai/scan-board', json12mb, async (req, res) => {
  try {
    const body = req.body as Partial<ScanBoardInput> | undefined;
    const result = await scanBoardImage({
      imageBase64: body?.imageBase64 ?? '',
      mimeType: body?.mimeType as ScanBoardInput['mimeType'],
      orientationHint: body?.orientationHint,
      turnHint: body?.turnHint,
    });
    res.json(result);
  } catch (err) {
    if (err instanceof InvalidBoardInputError) {
      res.status(400).json({ error: err.message });
      return;
    }
    if (err instanceof BoardNotFoundError) {
      res.status(422).json({ error: err.message });
      return;
    }
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Board scanning failed',
    });
  }
});

app.get('/api/ai/scouting-report', requireAuth, async (req, res) => {
  try {
    const stored = await userStore.getUserScoutingReport(req.authUser!.id);
    res.json({ scouting: stored });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to load scouting report',
    });
  }
});

app.post('/api/ai/scouting-report', requireAuth, async (req, res) => {
  try {
    const { games } = await userStore.getUserGames(req.authUser!.id);
    const stored = await generateScoutingReport(games);
    await userStore.saveUserScoutingReport(req.authUser!.id, stored);
    res.json({ scouting: stored });
  } catch (err) {
    if (err instanceof InsufficientGamesError) {
      res.status(400).json({ error: err.message });
      return;
    }
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to generate scouting report',
    });
  }
});

app.post('/api/ai/drill-hint', async (req, res) => {
  try {
    const input = validateDrillHintInput(req.body);
    const result = await generateDrillHint(input);
    res.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to generate drill hint';
    const isClientError =
      msg.includes('required') ||
      msg.includes('Invalid') ||
      msg.includes('hintLevel') ||
      msg.includes('JSON object');
    res.status(isClientError ? 400 : 500).json({ error: msg });
  }
});

const server = http.createServer(app);
const io = new SocketIOServer(server, {
  cors: {
    origin: ALLOWED_ORIGINS,
    methods: ['GET', 'POST'],
  },
});

io.on('connection', (socket) => {
  socket.on(
    'room:create',
    (
      payload: {
        playerName: string;
        timeControl: TimeControl;
        colorPreference: 'white' | 'black' | 'random';
        mode: 'standard' | 'friendly';
      },
      ack?: (res: { ok: boolean; room?: unknown; assignedColor?: string; error?: string }) => void,
    ) => {
      try {
        const { room, assignedColor } = roomManager.createRoom({
          playerId: socket.id,
          playerName: payload.playerName,
          timeControl: payload.timeControl,
          colorPreference: payload.colorPreference,
          mode: payload.mode,
        });
        socket.join(room.code);
        ack?.({ ok: true, room, assignedColor });
        io.to(room.code).emit('room:state', room);
      } catch (err) {
        ack?.({ ok: false, error: err instanceof Error ? err.message : 'Failed to create room' });
      }
    },
  );

  socket.on(
    'room:join',
    (
      payload: { code: string; playerName: string },
      ack?: (res: { ok: boolean; room?: unknown; assignedColor?: string; error?: string }) => void,
    ) => {
      try {
        const { room, assignedColor } = roomManager.joinRoom({
          code: payload.code,
          playerId: socket.id,
          playerName: payload.playerName,
        });
        socket.join(room.code);
        ack?.({ ok: true, room, assignedColor });
        io.to(room.code).emit('room:state', room);
      } catch (err) {
        ack?.({ ok: false, error: err instanceof Error ? err.message : 'Failed to join room' });
      }
    },
  );

  socket.on(
    'room:move',
    (
      payload: { code: string; from: string; to: string; promotion?: string },
      ack?: (res: { ok: boolean; error?: string }) => void,
    ) => {
      try {
        const room = roomManager.makeMove({
          code: payload.code,
          playerId: socket.id,
          from: payload.from,
          to: payload.to,
          promotion: payload.promotion,
        });
        io.to(room.code).emit('room:state', room);
        ack?.({ ok: true });
      } catch (err) {
        ack?.({ ok: false, error: err instanceof Error ? err.message : 'Illegal move' });
      }
    },
  );

  socket.on('room:draw-offer', (payload: { code: string }) => {
    try {
      const room = roomManager.offerDraw(payload.code, socket.id);
      io.to(room.code).emit('room:state', room);
    } catch {
      // ignore invalid
    }
  });

  socket.on('room:draw-respond', (payload: { code: string; accept: boolean }) => {
    try {
      const room = roomManager.respondDraw(payload.code, socket.id, payload.accept);
      io.to(room.code).emit('room:state', room);
    } catch {
      // ignore
    }
  });

  socket.on('room:takeback-request', (payload: { code: string }) => {
    try {
      const room = roomManager.requestTakeback(payload.code, socket.id);
      io.to(room.code).emit('room:state', room);
    } catch {
      // ignore
    }
  });

  socket.on('room:takeback-respond', (payload: { code: string; accept: boolean }) => {
    try {
      const room = roomManager.respondTakeback(payload.code, socket.id, payload.accept);
      io.to(room.code).emit('room:state', room);
    } catch {
      // ignore
    }
  });

  socket.on('room:resign', (payload: { code: string }) => {
    try {
      const room = roomManager.resign(payload.code, socket.id);
      io.to(room.code).emit('room:state', room);
    } catch {
      // ignore
    }
  });

  socket.on('room:rematch', (payload: { code: string }) => {
    try {
      const room = roomManager.voteRematch(payload.code, socket.id);
      io.to(room.code).emit('room:state', room);
    } catch {
      // ignore
    }
  });

  socket.on('room:chat', (payload: { code: string; text: string }) => {
    try {
      const room = roomManager.addChatMessage(payload.code, socket.id, payload.text);
      io.to(room.code).emit('room:state', room);
    } catch {
      // ignore
    }
  });

  socket.on('disconnect', () => {
    const updated = roomManager.handleDisconnect(socket.id);
    for (const room of updated) {
      io.to(room.code).emit('room:state', room);
    }
  });
});

setInterval(() => {
  const timedOut = roomManager.tickClocks();
  for (const room of timedOut) {
    io.to(room.code).emit('room:state', room);
  }
}, 500);

// Serve built client bundle in single-server production deployments
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const clientDistDir = path.resolve(__dirname, '../../client/dist');
if (fs.existsSync(clientDistDir)) {
  app.use(express.static(clientDistDir));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/socket.io')) {
      next();
      return;
    }
    res.sendFile(path.join(clientDistDir, 'index.html'));
  });
}

server.listen(PORT, async () => {
  const ok = await stockfishService.warmup();
  console.log(`Server running on http://localhost:${PORT} (Stockfish ready: ${ok})`);
});
