import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface ChessComRatings {
  rapid?: number;
  blitz?: number;
  bullet?: number;
  daily?: number;
}

export interface ChessComProfile {
  username: string;
  displayName?: string;
  avatarUrl?: string;
  title?: string;
  url: string;
  countryCode?: string;
  followers?: number;
  ratings: ChessComRatings;
  connectedAt: number;
  lastSyncedAt?: number;
}

export interface SavedGameReviewSummary {
  whiteAccuracy: number;
  blackAccuracy: number;
  analyzedAt: number;
  blunderCount: number;
  mistakeCount: number;
  inaccuracyCount: number;
  brilliantCount: number;
}

export interface ImportedChessComGame {
  id: string;
  url: string;
  archiveUrl: string;
  endTime: number;
  rated: boolean;
  timeClass: string;
  timeControl: string;
  eco: string;
  openingName: string;
  pgn: string;
  movesSan: string[];
  totalMoves: number;
  white: { username: string; rating: number; result: string };
  black: { username: string; rating: number; result: string };
  userColor: 'w' | 'b';
  userResult: 'win' | 'loss' | 'draw';
  chesscomAccuracies?: { white?: number; black?: number };
  savedReview?: SavedGameReviewSummary;
}

export interface ScoutingStrength {
  title: string;
  evidence: string;
}

export interface ScoutingWeakness {
  title: string;
  severity: 'high' | 'medium' | 'low';
  pattern: string;
  exampleGames: string[];
  fix: string;
}

export interface ScoutingOpeningStats {
  bestAsWhite: string[];
  worstAsWhite: string[];
  bestAsBlack: string[];
  worstAsBlack: string[];
}

export interface ScoutingPlanDay {
  day: number;
  title: string;
  focusArea: string;
  drillAction: string;
  minutes: number;
}

export interface ScoutingReport {
  headline: string;
  overallScore: number;
  strengths: ScoutingStrength[];
  weaknesses: ScoutingWeakness[];
  openingStats: ScoutingOpeningStats;
  timeTroubleInsight: string;
  sevenDayPlan: ScoutingPlanDay[];
  recommendedOpeningLessons: string[];
}

export interface StoredScoutingReport {
  report: ScoutingReport;
  generatedAt: number;
  gamesAnalyzed: number;
  modelUsed?: string;
}

export interface UserRecord {
  id: string;
  email: string;
  name: string;
  avatarUrl?: string;
  authProvider: 'email' | 'google' | 'both';
  googleSub?: string;
  passwordHash?: string;
  chesscom?: ChessComProfile;
  settings?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  avatarUrl?: string;
  authProvider: 'email' | 'google' | 'both';
  chesscom?: ChessComProfile;
  settings?: Record<string, unknown>;
  createdAt: number;
}

interface StoreSchema {
  users: UserRecord[];
  importedGamesByUser: Record<string, ImportedChessComGame[]>;
  archivesByUser: Record<string, string[]>;
  scoutingReportByUser: Record<string, StoredScoutingReport>;
}

const DEFAULT_STORE: StoreSchema = {
  users: [],
  importedGamesByUser: {},
  archivesByUser: {},
  scoutingReportByUser: {},
};

export function toPublicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatarUrl,
    authProvider: user.authProvider,
    chesscom: user.chesscom,
    settings: user.settings,
    createdAt: user.createdAt,
  };
}

export class UserStore {
  private readonly filePath: string;
  private data: StoreSchema | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(customFilePath?: string) {
    this.filePath =
      customFilePath ||
      process.env.USER_STORE_PATH ||
      path.resolve(__dirname, '../../data/store.json');
  }

  public getDataDir(): string {
    return path.dirname(this.filePath);
  }

  private async ensureLoaded(): Promise<StoreSchema> {
    if (this.data) return this.data;

    await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
    if (!fs.existsSync(this.filePath)) {
      this.data = structuredClone(DEFAULT_STORE);
      await this.flush();
      return this.data;
    }

    try {
      const raw = await fsp.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoreSchema>;
      this.data = {
        users: Array.isArray(parsed.users) ? parsed.users : [],
        importedGamesByUser:
          parsed.importedGamesByUser && typeof parsed.importedGamesByUser === 'object'
            ? parsed.importedGamesByUser
            : {},
        archivesByUser:
          parsed.archivesByUser && typeof parsed.archivesByUser === 'object'
            ? parsed.archivesByUser
            : {},
        scoutingReportByUser:
          parsed.scoutingReportByUser && typeof parsed.scoutingReportByUser === 'object'
            ? parsed.scoutingReportByUser
            : {},
      };
    } catch {
      this.data = structuredClone(DEFAULT_STORE);
    }
    return this.data;
  }

  private flush(): Promise<void> {
    const snapshot = JSON.stringify(this.data ?? DEFAULT_STORE, null, 2);
    this.writeQueue = this.writeQueue.then(async () => {
      await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
      await fsp.writeFile(tmpPath, snapshot, 'utf8');
      await fsp.rename(tmpPath, this.filePath);
    });
    return this.writeQueue;
  }

  async findUserById(id: string): Promise<UserRecord | undefined> {
    const store = await this.ensureLoaded();
    return store.users.find((u) => u.id === id);
  }

  async findUserByEmail(email: string): Promise<UserRecord | undefined> {
    const store = await this.ensureLoaded();
    const norm = email.trim().toLowerCase();
    return store.users.find((u) => u.email.toLowerCase() === norm);
  }

  async findUserByGoogleSub(sub: string): Promise<UserRecord | undefined> {
    const store = await this.ensureLoaded();
    return store.users.find((u) => u.googleSub === sub);
  }

  async createUser(user: UserRecord): Promise<UserRecord> {
    const store = await this.ensureLoaded();
    store.users.push(user);
    await this.flush();
    return user;
  }

  async updateUser(
    id: string,
    updater: (current: UserRecord) => UserRecord,
  ): Promise<UserRecord | undefined> {
    const store = await this.ensureLoaded();
    const idx = store.users.findIndex((u) => u.id === id);
    if (idx === -1) return undefined;
    const next = updater(store.users[idx]);
    store.users[idx] = next;
    await this.flush();
    return next;
  }

  async getUserGames(userId: string): Promise<{
    games: ImportedChessComGame[];
    archives: string[];
  }> {
    const store = await this.ensureLoaded();
    return {
      games: store.importedGamesByUser[userId] ?? [],
      archives: store.archivesByUser[userId] ?? [],
    };
  }

  async upsertUserGames(
    userId: string,
    incoming: ImportedChessComGame[],
    archives: string[],
  ): Promise<ImportedChessComGame[]> {
    const store = await this.ensureLoaded();
    const existing = store.importedGamesByUser[userId] ?? [];
    const byId = new Map<string, ImportedChessComGame>();

    for (const g of existing) {
      byId.set(g.id, g);
    }
    for (const g of incoming) {
      const prev = byId.get(g.id);
      byId.set(g.id, {
        ...g,
        savedReview: prev?.savedReview ?? g.savedReview,
      });
    }

    const merged = Array.from(byId.values()).sort((a, b) => b.endTime - a.endTime);
    store.importedGamesByUser[userId] = merged.slice(0, 150);
    store.archivesByUser[userId] = archives;
    await this.flush();
    return store.importedGamesByUser[userId];
  }

  async clearUserGames(userId: string): Promise<void> {
    const store = await this.ensureLoaded();
    delete store.importedGamesByUser[userId];
    delete store.archivesByUser[userId];
    delete store.scoutingReportByUser[userId];
    await this.flush();
  }

  async saveGameReviewSummary(
    userId: string,
    gameId: string,
    summary: SavedGameReviewSummary,
  ): Promise<ImportedChessComGame | undefined> {
    const store = await this.ensureLoaded();
    const games = store.importedGamesByUser[userId];
    if (!games) return undefined;
    const idx = games.findIndex((g) => g.id === gameId);
    if (idx === -1) return undefined;
    games[idx] = { ...games[idx], savedReview: summary };
    await this.flush();
    return games[idx];
  }

  async getUserScoutingReport(userId: string): Promise<StoredScoutingReport | null> {
    const store = await this.ensureLoaded();
    return store.scoutingReportByUser[userId] ?? null;
  }

  async saveUserScoutingReport(
    userId: string,
    stored: StoredScoutingReport,
  ): Promise<StoredScoutingReport> {
    const store = await this.ensureLoaded();
    store.scoutingReportByUser[userId] = stored;
    await this.flush();
    return stored;
  }
}

export const userStore = new UserStore();
