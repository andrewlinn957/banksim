import { parentPort, workerData } from 'node:worker_threads';
import { replayScore } from './leaderboardReplay';

if (!parentPort) throw new Error('Replay requires a worker thread');
try {
  parentPort.postMessage({ ok: true, score: await replayScore(workerData) });
} catch {
  parentPort.postMessage({ ok: false });
}
