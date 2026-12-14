import { canonicalBankStateHash } from '../application/sessionCodec';
import { REPLAY_ENGINE_VERSION, type SparseMonth } from '../application/replaySavePrototype';
import type { BrowserPlayerSession } from '../application/playerSession';
import type { FinishReason, LeaderboardEntry, RankedRun, RankingMetric } from '../application/leaderboard';

const base = (import.meta.env.VITE_BANKSIM_LEADERBOARD_API_URL || '').replace(/\/+$/, '');
export const leaderboardAvailable = Boolean(base);
async function request(path: string, init?: RequestInit) {
  const response = await fetch(base + path, { ...init, signal: AbortSignal.timeout(30000), cache: 'no-store' });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'The leaderboard is unavailable.');
  return result;
}
export async function fetchLeaderboard(sort: RankingMetric, dir: 'asc' | 'desc', end: FinishReason | ''): Promise<LeaderboardEntry[]> {
  return (await request('/v1/results?' + new URLSearchParams({sort,dir,...(end ? {end} : {})}))).results;
}
export async function submitRankedRun(key: string, recover: boolean, session: BrowserPlayerSession, cause: FinishReason, journal: SparseMonth[]) {
  const run: RankedRun = {
    runId: session.runId, engine: REPLAY_ENGINE_VERSION, scenarioId: session.scenarioId,
    plan: Boolean(session.openingState.threeYearPlan?.enabled), cause, journal,
    finalHash: await canonicalBankStateHash(session.bankState),
  };
  const response = await request('/v1/results', {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({key,recover,run}),
  });
  if (typeof response.username !== 'string') throw new Error('No leaderboard username returned. Refresh to try again.');
  return response.username;
}
