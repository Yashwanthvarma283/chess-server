import { describe, expect, it } from 'vitest';
import { RoomManager } from './roomManager.js';

describe('RoomManager', () => {
  it('creates a room, joins opponent, validates moves, and detects checkmate', () => {
    const manager = new RoomManager();
    const { room: created } = manager.createRoom({
      playerId: 'p1',
      playerName: 'Alice',
      timeControl: { label: '5+0 Blitz', initialSeconds: 300, incrementSeconds: 0 },
      colorPreference: 'white',
      mode: 'friendly',
    });

    expect(created.status).toBe('waiting');
    expect(created.players.w?.name).toBe('Alice');

    const { room: joined, assignedColor } = manager.joinRoom({
      code: created.code,
      playerId: 'p2',
      playerName: 'Bob',
    });
    expect(assignedColor).toBe('b');
    expect(joined.status).toBe('playing');

    // Fool's mate
    manager.makeMove({ code: created.code, playerId: 'p1', from: 'f2', to: 'f3' });
    manager.makeMove({ code: created.code, playerId: 'p2', from: 'e7', to: 'e5' });
    manager.makeMove({ code: created.code, playerId: 'p1', from: 'g2', to: 'g4' });
    const mated = manager.makeMove({ code: created.code, playerId: 'p2', from: 'd8', to: 'h4' });

    expect(mated.status).toBe('finished');
    expect(mated.result).toBe('0-1');
    expect(mated.resultReason).toContain('Checkmate');
  });
});
