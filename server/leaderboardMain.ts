import { createLeaderboard } from './leaderboard';
const origin = process.env.BANKSIM_LEADERBOARD_ORIGIN ?? 'http://127.0.0.1:4173';
const database = process.env.BANKSIM_LEADERBOARD_DATABASE;
if (!database || new URL(origin).origin !== origin) throw new Error('Provide a separate database path and exact frontend origin.');
const app = await createLeaderboard(database, origin);
await app.listen({host: '127.0.0.1', port: Number(process.env.BANKSIM_LEADERBOARD_PORT ?? 3002)});
for (const signal of ['SIGINT','SIGTERM']) process.once(signal, () => { void app.close(); });
