import { Chess } from 'chess.js';

export interface TimeControl {
  label: string;
  initialSeconds: number; // 0 = untimed
  incrementSeconds: number;
}

export interface RoomPlayer {
  id: string;
  name: string;
  color: 'w' | 'b';
  connected: boolean;
}

export interface RoomChatMessage {
  id: string;
  sender: string;
  color?: 'w' | 'b' | 'system';
  text: string;
  timestamp: number;
}

export interface RoomMoveRecord {
  san: string;
  uci: string;
  fen: string;
  color: 'w' | 'b';
}

export interface RoomPublicState {
  code: string;
  mode: 'standard' | 'friendly';
  timeControl: TimeControl;
  status: 'waiting' | 'playing' | 'finished';
  fen: string;
  turn: 'w' | 'b';
  moves: RoomMoveRecord[];
  players: {
    w: RoomPlayer | null;
    b: RoomPlayer | null;
  };
  clocks: {
    wMs: number;
    bMs: number;
  };
  result: '1-0' | '0-1' | '1/2-1/2' | null;
  resultReason: string | null;
  drawOfferBy: 'w' | 'b' | null;
  takebackOfferBy: 'w' | 'b' | null;
  rematchVotes: ('w' | 'b')[];
  chat: RoomChatMessage[];
}

interface InternalRoom {
  code: string;
  mode: 'standard' | 'friendly';
  timeControl: TimeControl;
  hostColorPref: 'white' | 'black' | 'random';
  status: 'waiting' | 'playing' | 'finished';
  chess: Chess;
  moves: RoomMoveRecord[];
  players: {
    w: RoomPlayer | null;
    b: RoomPlayer | null;
  };
  wMs: number;
  bMs: number;
  lastTurnStartedAt: number | null;
  result: '1-0' | '0-1' | '1/2-1/2' | null;
  resultReason: string | null;
  drawOfferBy: 'w' | 'b' | null;
  takebackOfferBy: 'w' | 'b' | null;
  rematchVotes: Set<'w' | 'b'>;
  chat: RoomChatMessage[];
  createdAt: number;
}

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export class RoomManager {
  private rooms = new Map<string, InternalRoom>();

  private generateCode(): string {
    for (let attempt = 0; attempt < 20; attempt++) {
      let code = '';
      for (let i = 0; i < 6; i++) {
        code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
      }
      if (!this.rooms.has(code)) return code;
    }
    return `${Date.now().toString(36).toUpperCase().slice(-6)}`;
  }

  public createRoom(params: {
    playerId: string;
    playerName: string;
    timeControl: TimeControl;
    colorPreference: 'white' | 'black' | 'random';
    mode: 'standard' | 'friendly';
  }): { room: RoomPublicState; assignedColor: 'w' | 'b' } {
    const code = this.generateCode();
    const assignedColor: 'w' | 'b' =
      params.colorPreference === 'white'
        ? 'w'
        : params.colorPreference === 'black'
          ? 'b'
          : Math.random() < 0.5
            ? 'w'
            : 'b';

    const initialMs = Math.max(0, params.timeControl.initialSeconds) * 1000;

    const room: InternalRoom = {
      code,
      mode: params.mode,
      timeControl: params.timeControl,
      hostColorPref: params.colorPreference,
      status: 'waiting',
      chess: new Chess(),
      moves: [],
      players: {
        w:
          assignedColor === 'w'
            ? { id: params.playerId, name: params.playerName.trim() || 'Player 1', color: 'w', connected: true }
            : null,
        b:
          assignedColor === 'b'
            ? { id: params.playerId, name: params.playerName.trim() || 'Player 1', color: 'b', connected: true }
            : null,
      },
      wMs: initialMs,
      bMs: initialMs,
      lastTurnStartedAt: null,
      result: null,
      resultReason: null,
      drawOfferBy: null,
      takebackOfferBy: null,
      rematchVotes: new Set(),
      chat: [
        {
          id: `sys-${Date.now()}`,
          sender: 'System',
          color: 'system',
          text: `${params.playerName.trim() || 'Player 1'} created the room (${params.timeControl.label}). Waiting for opponent...`,
          timestamp: Date.now(),
        },
      ],
      createdAt: Date.now(),
    };

    this.rooms.set(code, room);
    return { room: this.toPublicState(room), assignedColor };
  }

  public joinRoom(params: {
    code: string;
    playerId: string;
    playerName: string;
  }): { room: RoomPublicState; assignedColor: 'w' | 'b' | 'spectator' } {
    const code = params.code.trim().toUpperCase();
    const room = this.rooms.get(code);
    if (!room) {
      throw new Error(`Room "${code}" not found`);
    }

    const cleanName = params.playerName.trim() || 'Player';

    // Reconnecting existing player by socket id
    if (room.players.w?.id === params.playerId) {
      room.players.w.connected = true;
      return { room: this.toPublicState(room), assignedColor: 'w' };
    }
    if (room.players.b?.id === params.playerId) {
      room.players.b.connected = true;
      return { room: this.toPublicState(room), assignedColor: 'b' };
    }

    let assignedColor: 'w' | 'b' | 'spectator' = 'spectator';

    if (!room.players.w) {
      room.players.w = { id: params.playerId, name: cleanName, color: 'w', connected: true };
      assignedColor = 'w';
    } else if (!room.players.b) {
      room.players.b = { id: params.playerId, name: cleanName, color: 'b', connected: true };
      assignedColor = 'b';
    }

    if (room.players.w && room.players.b && room.status === 'waiting') {
      room.status = 'playing';
      room.lastTurnStartedAt = room.timeControl.initialSeconds > 0 ? Date.now() : null;
      room.chat.push({
        id: `sys-${Date.now()}`,
        sender: 'System',
        color: 'system',
        text: `${cleanName} joined! Game started.`,
        timestamp: Date.now(),
      });
    }

    return { room: this.toPublicState(room), assignedColor };
  }

  public makeMove(params: {
    code: string;
    playerId: string;
    from: string;
    to: string;
    promotion?: string;
  }): RoomPublicState {
    const room = this.rooms.get(params.code.toUpperCase());
    if (!room) throw new Error('Room not found');
    if (room.status !== 'playing') throw new Error('Game is not active');

    const turn = room.chess.turn();
    const activePlayer = room.players[turn];
    if (!activePlayer || activePlayer.id !== params.playerId) {
      throw new Error('Not your turn');
    }

    // Update clock for the moving side before applying move
    const now = Date.now();
    if (room.timeControl.initialSeconds > 0 && room.lastTurnStartedAt !== null) {
      const elapsed = Math.max(0, now - room.lastTurnStartedAt);
      if (turn === 'w') {
        room.wMs = Math.max(0, room.wMs - elapsed);
        if (room.wMs === 0) {
          this.finishGame(room, '0-1', 'White ran out of time');
          return this.toPublicState(room);
        }
      } else {
        room.bMs = Math.max(0, room.bMs - elapsed);
        if (room.bMs === 0) {
          this.finishGame(room, '1-0', 'Black ran out of time');
          return this.toPublicState(room);
        }
      }
    }

    const move = room.chess.move({
      from: params.from,
      to: params.to,
      promotion: params.promotion ?? 'q',
    });

    if (!move) {
      throw new Error('Illegal move');
    }

    // Apply increment to the player who just moved (only after first move per side or immediately)
    if (room.timeControl.initialSeconds > 0) {
      const incMs = room.timeControl.incrementSeconds * 1000;
      if (turn === 'w') room.wMs += incMs;
      else room.bMs += incMs;
      room.lastTurnStartedAt = now;
    }

    room.moves.push({
      san: move.san,
      uci: `${move.from}${move.to}${move.promotion ?? ''}`,
      fen: room.chess.fen(),
      color: move.color,
    });

    room.drawOfferBy = null;
    room.takebackOfferBy = null;

    if (room.chess.isCheckmate()) {
      const winner = move.color === 'w' ? '1-0' : '0-1';
      this.finishGame(room, winner, `Checkmate by ${move.color === 'w' ? 'White' : 'Black'}`);
    } else if (room.chess.isStalemate()) {
      this.finishGame(room, '1/2-1/2', 'Stalemate');
    } else if (room.chess.isInsufficientMaterial()) {
      this.finishGame(room, '1/2-1/2', 'Insufficient material');
    } else if (room.chess.isThreefoldRepetition()) {
      this.finishGame(room, '1/2-1/2', 'Threefold repetition');
    } else if (room.chess.isDraw()) {
      this.finishGame(room, '1/2-1/2', 'Draw (50-move rule)');
    }

    return this.toPublicState(room);
  }

  public offerDraw(code: string, playerId: string): RoomPublicState {
    const room = this.rooms.get(code.toUpperCase());
    if (!room || room.status !== 'playing') throw new Error('Game not active');
    const color = this.getPlayerColor(room, playerId);
    if (!color) throw new Error('Only players can offer a draw');
    room.drawOfferBy = color;
    return this.toPublicState(room);
  }

  public respondDraw(code: string, playerId: string, accept: boolean): RoomPublicState {
    const room = this.rooms.get(code.toUpperCase());
    if (!room || room.status !== 'playing') throw new Error('Game not active');
    const color = this.getPlayerColor(room, playerId);
    if (!color || !room.drawOfferBy || room.drawOfferBy === color) {
      throw new Error('No pending draw offer for you');
    }
    if (accept) {
      this.finishGame(room, '1/2-1/2', 'Draw by mutual agreement');
    } else {
      room.drawOfferBy = null;
    }
    return this.toPublicState(room);
  }

  public requestTakeback(code: string, playerId: string): RoomPublicState {
    const room = this.rooms.get(code.toUpperCase());
    if (!room || room.status !== 'playing') throw new Error('Game not active');
    if (room.mode !== 'friendly') throw new Error('Takebacks are only enabled in Friendly mode');
    const color = this.getPlayerColor(room, playerId);
    if (!color || room.moves.length === 0) throw new Error('Cannot request takeback');
    room.takebackOfferBy = color;
    return this.toPublicState(room);
  }

  public respondTakeback(code: string, playerId: string, accept: boolean): RoomPublicState {
    const room = this.rooms.get(code.toUpperCase());
    if (!room || room.status !== 'playing') throw new Error('Game not active');
    const color = this.getPlayerColor(room, playerId);
    if (!color || !room.takebackOfferBy || room.takebackOfferBy === color) {
      throw new Error('No pending takeback request');
    }
    if (accept && room.moves.length > 0) {
      room.chess.undo();
      room.moves.pop();
    }
    room.takebackOfferBy = null;
    return this.toPublicState(room);
  }

  public resign(code: string, playerId: string): RoomPublicState {
    const room = this.rooms.get(code.toUpperCase());
    if (!room || room.status !== 'playing') throw new Error('Game not active');
    const color = this.getPlayerColor(room, playerId);
    if (!color) throw new Error('Only players can resign');
    const result = color === 'w' ? '0-1' : '1-0';
    this.finishGame(room, result, `${color === 'w' ? 'White' : 'Black'} resigned`);
    return this.toPublicState(room);
  }

  public voteRematch(code: string, playerId: string): RoomPublicState {
    const room = this.rooms.get(code.toUpperCase());
    if (!room || room.status !== 'finished') throw new Error('Game is not finished');
    const color = this.getPlayerColor(room, playerId);
    if (!color) throw new Error('Only players can request rematch');

    room.rematchVotes.add(color);
    if (room.rematchVotes.has('w') && room.rematchVotes.has('b')) {
      // Swap colors for rematch
      const prevW = room.players.w;
      const prevB = room.players.b;
      room.players.w = prevB ? { ...prevB, color: 'w' } : null;
      room.players.b = prevW ? { ...prevW, color: 'b' } : null;
      room.chess = new Chess();
      room.moves = [];
      room.status = 'playing';
      room.result = null;
      room.resultReason = null;
      room.drawOfferBy = null;
      room.takebackOfferBy = null;
      room.rematchVotes.clear();
      const initialMs = Math.max(0, room.timeControl.initialSeconds) * 1000;
      room.wMs = initialMs;
      room.bMs = initialMs;
      room.lastTurnStartedAt = initialMs > 0 ? Date.now() : null;
      room.chat.push({
        id: `sys-${Date.now()}`,
        sender: 'System',
        color: 'system',
        text: 'Rematch started with swapped colors!',
        timestamp: Date.now(),
      });
    }
    return this.toPublicState(room);
  }

  public addChatMessage(code: string, playerId: string, text: string): RoomPublicState {
    const room = this.rooms.get(code.toUpperCase());
    if (!room) throw new Error('Room not found');
    const clean = text.trim().slice(0, 400);
    if (!clean) return this.toPublicState(room);
    const color = this.getPlayerColor(room, playerId);
    const sender = color ? room.players[color]?.name ?? 'Player' : 'Spectator';
    room.chat.push({
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      sender,
      color: color ?? 'system',
      text: clean,
      timestamp: Date.now(),
    });
    if (room.chat.length > 100) room.chat.shift();
    return this.toPublicState(room);
  }

  public handleDisconnect(playerId: string): RoomPublicState[] {
    const updated: RoomPublicState[] = [];
    for (const room of this.rooms.values()) {
      let changed = false;
      if (room.players.w?.id === playerId) {
        room.players.w.connected = false;
        changed = true;
      }
      if (room.players.b?.id === playerId) {
        room.players.b.connected = false;
        changed = true;
      }
      if (changed) {
        updated.push(this.toPublicState(room));
      }
    }
    return updated;
  }

  public tickClocks(): RoomPublicState[] {
    const timedOutRooms: RoomPublicState[] = [];
    const now = Date.now();

    for (const room of this.rooms.values()) {
      if (room.status !== 'playing' || room.timeControl.initialSeconds <= 0 || room.lastTurnStartedAt === null) {
        continue;
      }
      const turn = room.chess.turn();
      const elapsed = now - room.lastTurnStartedAt;
      const remaining = (turn === 'w' ? room.wMs : room.bMs) - elapsed;
      if (remaining <= 0) {
        if (turn === 'w') {
          room.wMs = 0;
          this.finishGame(room, '0-1', 'White ran out of time');
        } else {
          room.bMs = 0;
          this.finishGame(room, '1-0', 'Black ran out of time');
        }
        timedOutRooms.push(this.toPublicState(room));
      }
    }
    return timedOutRooms;
  }

  public getRoom(code: string): RoomPublicState | null {
    const room = this.rooms.get(code.trim().toUpperCase());
    return room ? this.toPublicState(room) : null;
  }

  private getPlayerColor(room: InternalRoom, playerId: string): 'w' | 'b' | null {
    if (room.players.w?.id === playerId) return 'w';
    if (room.players.b?.id === playerId) return 'b';
    return null;
  }

  private finishGame(room: InternalRoom, result: '1-0' | '0-1' | '1/2-1/2', reason: string): void {
    room.status = 'finished';
    room.result = result;
    room.resultReason = reason;
    room.lastTurnStartedAt = null;
    room.drawOfferBy = null;
    room.takebackOfferBy = null;
    room.chat.push({
      id: `sys-${Date.now()}`,
      sender: 'System',
      color: 'system',
      text: `Game Over (${result}): ${reason}`,
      timestamp: Date.now(),
    });
  }

  private toPublicState(room: InternalRoom): RoomPublicState {
    const now = Date.now();
    let wMs = room.wMs;
    let bMs = room.bMs;
    if (room.status === 'playing' && room.timeControl.initialSeconds > 0 && room.lastTurnStartedAt !== null) {
      const elapsed = Math.max(0, now - room.lastTurnStartedAt);
      if (room.chess.turn() === 'w') {
        wMs = Math.max(0, wMs - elapsed);
      } else {
        bMs = Math.max(0, bMs - elapsed);
      }
    }

    return {
      code: room.code,
      mode: room.mode,
      timeControl: room.timeControl,
      status: room.status,
      fen: room.chess.fen(),
      turn: room.chess.turn(),
      moves: [...room.moves],
      players: {
        w: room.players.w ? { ...room.players.w } : null,
        b: room.players.b ? { ...room.players.b } : null,
      },
      clocks: { wMs, bMs },
      result: room.result,
      resultReason: room.resultReason,
      drawOfferBy: room.drawOfferBy,
      takebackOfferBy: room.takebackOfferBy,
      rematchVotes: Array.from(room.rematchVotes),
      chat: [...room.chat],
    };
  }
}

export const roomManager = new RoomManager();
