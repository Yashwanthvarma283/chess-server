import { generateGeminiJson } from './geminiClient.js';
import type {
  ImportedChessComGame,
  ScoutingPlanDay,
  ScoutingReport,
  ScoutingStrength,
  ScoutingWeakness,
  StoredScoutingReport,
} from '../storage/userStore.js';

export const MIN_SCOUTING_GAMES = 3;
export const MAX_SCOUTING_GAMES = 40;

export const GAMBIT_AI_OPENING_NAMES = [
  "Queen's Gambit",
  "King's Gambit",
  'Stafford Gambit',
  'Evans Gambit',
  'Danish Gambit',
  'Scotch Gambit',
  'Englund Gambit',
  'Budapest Gambit',
  'Smith-Morra Gambit',
  'Benko Gambit',
  'Blackmar-Diemer Gambit',
  'Halloween Gambit',
  'Rousseau Gambit',
  'Vienna Gambit',
  'Italian Game (Giuoco Piano & Fried Liver)',
  'Ruy Lopez (Spanish Game)',
  'Sicilian Defense (Najdorf & Dragon)',
  'French Defense',
  'Caro-Kann Defense',
  'London System',
  "King's Indian Defense",
  'Scandinavian Defense',
  'Albin Countergambit',
  'Fried Liver Attack',
  'Scotch Game',
  "Petrov's Defense",
  'Nimzo-Indian Defense',
  'Pirc Defense',
  'English Opening',
  'Réti Opening',
];

export class InsufficientGamesError extends Error {
  public readonly statusCode = 400;
  constructor(count: number) {
    super(
      `At least ${MIN_SCOUTING_GAMES} imported games are required to generate a scouting report (currently ${count}). Sync more games from Chess.com first.`,
    );
    this.name = 'InsufficientGamesError';
  }
}

function formatGameDate(endTimeSec: number): string {
  try {
    return new Date(endTimeSec * 1000).toISOString().slice(0, 10);
  } catch {
    return 'unknown-date';
  }
}

export function compactGamesForScouting(
  games: ImportedChessComGame[],
  maxGames = MAX_SCOUTING_GAMES,
): { serialized: string; gamesIncluded: number; summaryLine: string } {
  const sorted = [...games]
    .sort((a, b) => (b.endTime || 0) - (a.endTime || 0))
    .slice(0, maxGames);

  let whiteWins = 0;
  let whiteLosses = 0;
  let whiteDraws = 0;
  let blackWins = 0;
  let blackLosses = 0;
  let blackDraws = 0;
  const byTimeClass: Record<string, { w: number; l: number; d: number }> = {};

  const lines = sorted.map((g, idx) => {
    const isWhite = g.userColor === 'w';
    const userSide = isWhite ? g.white : g.black;
    const oppSide = isWhite ? g.black : g.white;

    if (isWhite) {
      if (g.userResult === 'win') whiteWins++;
      else if (g.userResult === 'loss') whiteLosses++;
      else whiteDraws++;
    } else {
      if (g.userResult === 'win') blackWins++;
      else if (g.userResult === 'loss') blackLosses++;
      else blackDraws++;
    }

    const tcKey = g.timeClass || 'other';
    if (!byTimeClass[tcKey]) byTimeClass[tcKey] = { w: 0, l: 0, d: 0 };
    if (g.userResult === 'win') byTimeClass[tcKey].w++;
    else if (g.userResult === 'loss') byTimeClass[tcKey].l++;
    else byTimeClass[tcKey].d++;

    const reviewPart = g.savedReview
      ? `Review(acc=${isWhite ? g.savedReview.whiteAccuracy : g.savedReview.blackAccuracy}%,blunders=${g.savedReview.blunderCount},mistakes=${g.savedReview.mistakeCount},inacc=${g.savedReview.inaccuracyCount},bril=${g.savedReview.brilliantCount})`
      : g.chesscomAccuracies
        ? `CCAcc=${isWhite ? g.chesscomAccuracies.white ?? '?' : g.chesscomAccuracies.black ?? '?'}%`
        : 'NoReview';

    const movesCompact = (g.movesSan ?? []).join(' ');
    const term = isWhite ? g.white?.result : g.black?.result;

    return `G${idx + 1} | ${formatGameDate(g.endTime)} | ${isWhite ? 'W' : 'B'} (${userSide?.rating || '?'}) vs ${oppSide?.username || 'opp'} (${oppSide?.rating || '?'}) | ${tcKey}(${g.timeControl || '?'}) | ${g.userResult.toUpperCase()}${term ? `/${term}` : ''} | ${g.eco || '-'} ${g.openingName || 'Unknown'} | ${g.totalMoves || Math.ceil((g.movesSan?.length || 0) / 2)}m | ${reviewPart} | ${movesCompact}`;
  });

  const tcSummary = Object.entries(byTimeClass)
    .map(([k, v]) => `${k}: ${v.w}W-${v.l}L-${v.d}D`)
    .join(', ');

  const summaryLine = `Total=${sorted.length} | AsWhite=${whiteWins}W-${whiteLosses}L-${whiteDraws}D | AsBlack=${blackWins}W-${blackLosses}L-${blackDraws}D | TimeClasses=[${tcSummary}]`;

  return {
    serialized: lines.join('\n'),
    gamesIncluded: sorted.length,
    summaryLine,
  };
}

function toStringArray(value: unknown, maxItems = 8): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean)
    .slice(0, maxItems);
}

function clampScore(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 50;
  return Math.max(0, Math.min(100, Math.round(num)));
}

export function validateScoutingReport(raw: unknown): ScoutingReport {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Scouting report response was not a valid JSON object.');
  }

  const obj = raw as Record<string, unknown>;

  const strengths: ScoutingStrength[] = Array.isArray(obj.strengths)
    ? obj.strengths
        .map((s) => {
          const item = s as Record<string, unknown>;
          const title = typeof item?.title === 'string' ? item.title.trim() : '';
          const evidence = typeof item?.evidence === 'string' ? item.evidence.trim() : '';
          if (!title) return null;
          return { title, evidence: evidence || 'Consistent positive pattern across recent games.' };
        })
        .filter((x): x is ScoutingStrength => x !== null)
        .slice(0, 6)
    : [];

  const weaknesses: ScoutingWeakness[] = Array.isArray(obj.weaknesses)
    ? obj.weaknesses
        .map((w) => {
          const item = w as Record<string, unknown>;
          const title = typeof item?.title === 'string' ? item.title.trim() : '';
          if (!title) return null;
          const sevRaw = typeof item?.severity === 'string' ? item.severity.toLowerCase() : 'medium';
          const severity: 'high' | 'medium' | 'low' =
            sevRaw === 'high' || sevRaw === 'low' ? sevRaw : 'medium';
          return {
            title,
            severity,
            pattern: typeof item?.pattern === 'string' ? item.pattern.trim() : '',
            exampleGames: toStringArray(item?.exampleGames, 4),
            fix: typeof item?.fix === 'string' ? item.fix.trim() : '',
          };
        })
        .filter((x): x is ScoutingWeakness => x !== null)
        .slice(0, 6)
    : [];

  const openingObj =
    obj.openingStats && typeof obj.openingStats === 'object'
      ? (obj.openingStats as Record<string, unknown>)
      : {};

  const sevenDayPlan: ScoutingPlanDay[] = Array.isArray(obj.sevenDayPlan)
    ? obj.sevenDayPlan
        .map((d, idx) => {
          const item = d as Record<string, unknown>;
          const dayNum = Number(item?.day);
          const day = Number.isInteger(dayNum) && dayNum >= 1 && dayNum <= 7 ? dayNum : idx + 1;
          const title = typeof item?.title === 'string' ? item.title.trim() : `Day ${day} Training`;
          const minsNum = Number(item?.minutes);
          const minutes = Number.isFinite(minsNum) ? Math.max(5, Math.min(180, Math.round(minsNum))) : 25;
          return {
            day,
            title,
            focusArea: typeof item?.focusArea === 'string' ? item.focusArea.trim() : 'Core skill',
            drillAction:
              typeof item?.drillAction === 'string'
                ? item.drillAction.trim()
                : 'Review key positions and drill candidate moves.',
            minutes,
          };
        })
        .sort((a, b) => a.day - b.day)
        .slice(0, 7)
    : [];

  return {
    headline:
      typeof obj.headline === 'string' && obj.headline.trim()
        ? obj.headline.trim()
        : 'Cross-Game Scouting Report',
    overallScore: clampScore(obj.overallScore),
    strengths,
    weaknesses,
    openingStats: {
      bestAsWhite: toStringArray(openingObj.bestAsWhite, 5),
      worstAsWhite: toStringArray(openingObj.worstAsWhite, 5),
      bestAsBlack: toStringArray(openingObj.bestAsBlack, 5),
      worstAsBlack: toStringArray(openingObj.worstAsBlack, 5),
    },
    timeTroubleInsight:
      typeof obj.timeTroubleInsight === 'string' && obj.timeTroubleInsight.trim()
        ? obj.timeTroubleInsight.trim()
        : 'Compare your blitz/bullet results against rapid games to identify pace-related drops.',
    sevenDayPlan,
    recommendedOpeningLessons: toStringArray(obj.recommendedOpeningLessons, 6),
  };
}

export async function generateScoutingReport(
  games: ImportedChessComGame[],
): Promise<StoredScoutingReport> {
  if (!Array.isArray(games) || games.length < MIN_SCOUTING_GAMES) {
    throw new InsufficientGamesError(Array.isArray(games) ? games.length : 0);
  }

  const { serialized, gamesIncluded, summaryLine } = compactGamesForScouting(games, MAX_SCOUTING_GAMES);

  const systemInstruction = `You are a Grandmaster Chess Coach and Performance Analyst creating a deep cross-game scouting report.
Analyze ALL provided games together (openings, middlegame tactics, king safety, piece activity, conversions, endgames, time-class splits, and termination causes such as timeout/checkmate/resignation).
Ground every single claim in concrete evidence from the supplied games (reference game IDs like "G3" or "G12", opponent usernames, openings, and move patterns).
Be honest, constructive, specific, and immediately actionable.`;

  const prompt = `Here are the player's latest ${gamesIncluded} Chess.com games:
SUMMARY: ${summaryLine}

GAMES:
${serialized}

AVAILABLE GAMBITAI OPENING LESSONS (prefer exact matches for recommendedOpeningLessons when relevant):
${GAMBIT_AI_OPENING_NAMES.join(', ')}

Return ONLY valid JSON matching this exact structure:
{
  "headline": "<sharp 1-sentence executive summary of playing style & biggest growth lever>",
  "overallScore": <integer 0-100 reflecting overall form, resilience, and accuracy>,
  "strengths": [
    { "title": "<short strength title>", "evidence": "<specific game IDs / opening / statistical proof>" }
  ],
  "weaknesses": [
    {
      "title": "<specific recurring leak>",
      "severity": "high" | "medium" | "low",
      "pattern": "<what actually happens across games>",
      "exampleGames": ["G2 vs opponent (opening, move ...)", "G7 ..."],
      "fix": "<concrete habit or calculation rule to eliminate this leak>"
    }
  ],
  "openingStats": {
    "bestAsWhite": ["<Opening name (W-L-D)>"],
    "worstAsWhite": ["<Opening name (W-L-D)>"],
    "bestAsBlack": ["<Opening name (W-L-D)>"],
    "worstAsBlack": ["<Opening name (W-L-D)>"]
  },
  "timeTroubleInsight": "<analysis of performance by timeClass, timeout terminations, and rapid vs blitz/bullet tendencies>",
  "sevenDayPlan": [
    {
      "day": 1,
      "title": "<concise day title>",
      "focusArea": "<targeted theme>",
      "drillAction": "<exact actionable training session referencing GambitAI tools like Blunder Drills, Openings Coach, or Play vs Bot>",
      "minutes": 25
    }
  ],
  "recommendedOpeningLessons": ["<exact names from the Available GambitAI Opening Lessons list>"]
}

REQUIREMENTS:
- Provide 2-4 strengths and 3-5 weaknesses sorted by severity (high first).
- Provide a complete 7-day plan (day 1 through day 7).
- Keep all strings crisp, readable, and free of markdown bold (**).`;

  const result = await generateGeminiJson<ScoutingReport>({
    systemInstruction,
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    thinkingLevel: 'high',
    maxOutputTokens: 16384,
    timeoutMs: 90_000,
    validate: validateScoutingReport,
  });

  return {
    report: result.data,
    generatedAt: Date.now(),
    gamesAnalyzed: gamesIncluded,
    modelUsed: result.modelUsed,
  };
}
