import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { leaderboardKey, rankingMetrics, type RankingMetric, type LeaderboardEntry } from '../src/application/leaderboard';
import { verifyInWorker } from './leaderboardVerify';
import { allocateLeaderboardAlias } from './leaderboardNames';

const order: Record<RankingMetric,string> = {
  averageMonthlyProfit: 'r.average_monthly_profit', totalProfit: 'r.total_profit', totalAssets: 'r.total_assets',
  months: 'r.months', totalCapitalHeadroom: 'm.total_capital_headroom', leverageHeadroom: 'm.leverage_headroom',
  lcr: 'm.lcr', nsfr: 'm.nsfr',
};
const digest = (key: string) => createHash('sha256').update(key).digest();
export async function createLeaderboard(databasePath: string, origin: string) {
  const app = Fastify({bodyLimit: 256 * 1024, logger: false});
  await app.register(rateLimit, {global:false});
  app.addHook('onRequest', async (_req, reply) => { reply.header('Cache-Control', 'no-store'); });
  const db = new Database(databasePath);
  db.pragma('foreign_keys = ON');
  db.pragma('journal_mode = WAL');
  app.addHook('onClose', async () => { db.close(); });
  db.exec(`
    CREATE TABLE IF NOT EXISTS leaderboard_players(
      name_ci TEXT PRIMARY KEY, username TEXT NOT NULL, key_hash BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS leaderboard_key_hash ON leaderboard_players(key_hash);
    CREATE TABLE IF NOT EXISTS leaderboard_runs(
      run_id TEXT PRIMARY KEY, name_ci TEXT NOT NULL REFERENCES leaderboard_players,
      final_hash TEXT NOT NULL, cause TEXT NOT NULL, months INTEGER NOT NULL, total_assets REAL NOT NULL,
      total_profit REAL NOT NULL, average_monthly_profit REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS leaderboard_closing_metrics(
      run_id TEXT PRIMARY KEY REFERENCES leaderboard_runs(run_id),
      total_capital_headroom REAL, leverage_headroom REAL, lcr REAL, nsfr REAL
    );
  `);
  const aliasTaken = db.prepare('SELECT 1 FROM leaderboard_players WHERE name_ci = ?');
  const byKey = db.prepare('SELECT name_ci, username FROM leaderboard_players WHERE key_hash = ? LIMIT 2');
  const lookup = (hash: Buffer) => byKey.all(hash) as { name_ci:string; username:string }[];
  const existing = db.prepare('SELECT name_ci, final_hash FROM leaderboard_runs WHERE run_id = ?');
  const claim = db.prepare('INSERT INTO leaderboard_players VALUES (?, ?, ?)');
  const capacity = db.prepare('SELECT count(*) AS amount FROM leaderboard_runs');
  const add = db.prepare('INSERT INTO leaderboard_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const addMetrics = db.prepare('INSERT OR IGNORE INTO leaderboard_closing_metrics VALUES (?, ?, ?, ?, ?)');
  const persist = db.transaction((runId: string, finalHash: string, key: Buffer, recover: boolean, scores: Omit<LeaderboardEntry,'username'>) => {
    const accounts = lookup(key);
    if (accounts.length > 1 || (recover && accounts.length === 0)) return {status:'key'};
    const account = accounts[0];
    const previous = existing.get(runId) as {name_ci:string;final_hash:string} | undefined;
    if (previous) {
      if (!account || previous.name_ci !== account.name_ci || previous.final_hash !== finalHash) return {status:'duplicate'};
      addMetrics.run(runId,scores.totalCapitalHeadroom,scores.leverageHeadroom,scores.lcr,scores.nsfr);
      return {status:'existing',username:account.username};
    }
    if ((capacity.get() as {amount:number}).amount >= 50000) return {status:'capacity'};
    const name = account?.username ?? allocateLeaderboardAlias(candidate => Boolean(aliasTaken.get(candidate)));
    const id = account?.name_ci ?? name.toLowerCase();
    if (!account) claim.run(id,name,key);
    add.run(runId,id,finalHash,scores.cause,scores.months,scores.totalAssets,scores.totalProfit,scores.averageMonthlyProfit);
    addMetrics.run(runId,scores.totalCapitalHeadroom,scores.leverageHeadroom,scores.lcr,scores.nsfr);
    return {status:'created',username:name};
  });
  const list = Object.fromEntries(rankingMetrics.flatMap(metric => ['desc','asc'].map(dir => [metric + ':' + dir, db.prepare(`
    SELECT p.username, r.cause, r.months, r.total_assets AS totalAssets,
      r.total_profit AS totalProfit, r.average_monthly_profit AS averageMonthlyProfit,
      m.total_capital_headroom AS totalCapitalHeadroom, m.leverage_headroom AS leverageHeadroom, m.lcr, m.nsfr
    FROM leaderboard_runs r JOIN leaderboard_players p USING(name_ci)
    LEFT JOIN leaderboard_closing_metrics m USING(run_id)
    WHERE (? IS NULL OR r.cause = ?)
    ORDER BY ${order[metric]} IS NULL, ${order[metric]} ${dir}, r.run_id ASC LIMIT 100`)])));
  app.get<{Querystring:{sort?: string; dir?: string; end?: string}}>('/v1/results', {config:{rateLimit:{max:90,timeWindow:'1 minute'}}}, async (req,reply) => {
    const {sort = rankingMetrics[0], dir = 'desc', end} = req.query;
    if (!rankingMetrics.some(metric => metric === sort) || !['asc','desc'].includes(dir) ||
      (end !== undefined && end !== 'retired' && end !== 'bank_failure')) return reply.code(400).send({error:'Invalid leaderboard filter'});
    return {results:list[sort + ':' + dir].all(end ?? null,end ?? null)};
  });
  let verifying = false;
  app.post('/v1/results', {config:{rateLimit:{max:10,timeWindow:'1 minute'}}}, async (req,reply) => {
    if (req.headers.origin !== origin) return reply.code(403).send({error:'Invalid origin'});
    const body = req.body as {key?:unknown;recover?:unknown;run?:unknown} | null;
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(k => !['key','recover','run'].includes(k))) {
      return reply.code(400).send({error:'Usernames are generated automatically. Refresh BankSim to submit.'});
    }
    const {key,recover,run} = body;
    if (typeof key !== 'string' || !leaderboardKey.test(key) || typeof recover !== 'boolean') {
      return reply.code(400).send({error:'Invalid player key'});
    }
    const fingerprint = digest(key);
    const matches = lookup(fingerprint);
    if (matches.length > 1) return reply.code(409).send({error:'This legacy key matches more than one player.'});
    if (recover && matches.length === 0) return reply.code(404).send({error:'No player found for that key.'});
    if (verifying) return reply.code(503).send({error:'Another run is being verified. Try again shortly.'});
    verifying = true;
    try {
      let scores: Awaited<ReturnType<typeof verifyInWorker>>;
      try { scores = await verifyInWorker(run); }
      catch { return reply.code(503).send({error:'Replay verification could not finish. Try again shortly.'}); }
      if (!scores) return reply.code(422).send({error:'This run could not be verified and was not ranked.'});
      const { runId, finalHash } = run as { runId: string; finalHash: string };
      const result = persist.immediate(runId,finalHash,fingerprint,recover,scores);
      if (result.status === 'capacity') return reply.code(503).send({error:'The leaderboard has reached capacity.'});
      if (result.status === 'key') return reply.code(409).send({error:'Player key could not be matched.'});
      if (result.status === 'duplicate') return reply.code(409).send({error:'This run is already on the leaderboard.'});
      return reply.code(result.status === 'created' ? 201 : 200).send({accepted:true, username:result.username});
    } finally { verifying = false; }
  });
  return app;
}
