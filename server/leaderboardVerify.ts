import { Worker } from 'node:worker_threads';
import type { LeaderboardEntry } from '../src/application/leaderboard';

type Score = Omit<LeaderboardEntry,'username'>;
export class ReplayUnavailable extends Error {}

export function verifyInWorker(input: unknown): Promise<Score | undefined> {
  const worker = new Worker(new URL('./leaderboardWorker.js', import.meta.url), {
    workerData: input,
    resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
  });
  return new Promise((resolve,reject) => {
    let stopping = false;
    const finish = (score?: Score, unavailable = false) => {
      if (stopping) return;
      stopping = true;
      clearTimeout(timer);
      // Release the single replay slot only once the old worker has stopped.
      void worker.terminate().then(
        () => unavailable ? reject(new ReplayUnavailable()) : resolve(score),
        () => reject(new ReplayUnavailable()),
      );
    };
    const timer = setTimeout(() => finish(undefined,true), 15000);
    worker.once('message', m => finish(m?.ok === true ? m.score : undefined));
    worker.once('error', () => finish(undefined,true));
    worker.once('exit', () => finish(undefined,true));
  });
}
