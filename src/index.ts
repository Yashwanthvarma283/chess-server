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
import { roomManager, type TimeControl } from './multiplayer/roomManager.js';

const PORT = Number(process.env.PORT ?? 3001);
const CLIENT_ORIGINS = (process.env.CLIENT_ORIGIN ?? 'http://localhost:5173')
  .split(',')
  .map((o) => o.trim().replace(/\/+$/, ''))
  .filter(Boolean);
const ALLOWED_ORIGINS = Array.from(
  new Set([...CLIENT_ORIGINS, 'http://localhost:5173', 'http://127.0.0.1:5173']),
);

const app = express();
app.use(
  cors({
    origin: ALLOWED_ORIGINS,
    credentials: true,
  }),
);
app.use(express.json({ limit: '2mb' }));

app.get('/api/health', async (_req, res) => {
  const sfOk = await stockfishService.warmup();
  res.json({
    ok: true,
    stockfish: {
      ready: sfOk,
      binaryPath: stockfishService.binaryPath,
    },
    ai: {
      configured: Boolean(process.env.GEMINI_API_KEY),
      primaryModel: process.env.GEMINI_MODEL || 'gemini-4-hydrogen',
    },
  });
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
    const { moves, depth, startFen } = req.body as {
      moves?: string[];
      depth?: number;
      startFen?: string;
    };
    if (!Array.isArray(moves) || moves.length === 0) {
      res.status(400).json({ error: 'moves array is required' });
      return;
    }
    const review = await stockfishService.reviewGame(moves, { depth, startFen });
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
