import type { SparseMonth } from './replaySavePrototype';

export const LEADERBOARD_MONTH_LIMIT = 120;
export const leaderboardKey = /^[0-9a-f]{48}$/;
export const rankingMetrics = ['totalAssets', 'totalProfit', 'averageMonthlyProfit', 'months', 'totalCapitalHeadroom', 'leverageHeadroom', 'lcr', 'nsfr'] as const;
export type RankingMetric = typeof rankingMetrics[number];
export type FinishReason = 'retired' | 'bank_failure';
export interface LeaderboardEntry {
  username: string;
  cause: FinishReason;
  months: number;
  totalAssets: number;
  totalProfit: number;
  averageMonthlyProfit: number;
  totalCapitalHeadroom: number | null;
  leverageHeadroom: number | null;
  lcr: number | null;
  nsfr: number | null;
}
export interface RankedRun {
  runId: string;
  engine: string;
  scenarioId: string | null;
  plan: boolean;
  cause: FinishReason;
  journal: SparseMonth[];
  finalHash: string;
}
