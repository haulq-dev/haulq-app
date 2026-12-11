/**
 * Scheduling for the weekly digest, in the shape of
 * `exceptions/detention-scan-loop.ts`. It wakes hourly; `digest.ts` decides
 * whether an org's week is already done.
 *
 * Off unless `QUINN_DIGEST_ENABLED`. Started by the worker, and by the API
 * (the worker isn't deployed yet). Both at once is safe: the week is claimed
 * under a database lock.
 */

import { runDigestPass, type DigestDeps } from './digest.ts';

export const DIGEST_POLL_MS = 60 * 60 * 1000;

export function startQuinnDigestLoop(deps: DigestDeps, intervalMs = DIGEST_POLL_MS): { stop(): Promise<void> } {
  let stopping = false;
  let wake: (() => void) | null = null;

  const pause = () =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, intervalMs);
      timer.unref?.();
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  const finished = (async () => {
    deps.log.info({ intervalMs }, 'quinn digest loop started');
    while (!stopping) {
      try {
        await runDigestPass(deps);
      } catch (error) {
        deps.log.error({ err: error instanceof Error ? error.message : String(error) }, 'quinn digest pass failed');
      }
      if (stopping) break;
      await pause();
    }
  })();

  return {
    async stop() {
      stopping = true;
      wake?.();
      await finished;
    },
  };
}
