import { reviewMemories, type Principal, type Service } from "@technodotventures/smartware-core";
import type { Log } from "./log.js";

/** Single-flight timer. A slow review delays the next pass and shutdown waits for a running commit. */
export function startReview(svc: Service, principal: Principal, scope: string | undefined, intervalMs: number, log: Log) {
  let stopped = false;
  let active: Promise<void> | undefined;
  function schedule(): NodeJS.Timeout {
    const timer = setTimeout(() => {
      active = reviewMemories(svc, principal, { scope }).then(result => {
        log.info("memory review complete", { scanned: result.scanned, merged: result.merged.length,
          linked: result.linked.length, trimmed: result.trimmed.length });
      }).catch(() => log.warn("memory review failed")).finally(() => {
        if (!stopped) next = schedule();
      });
    }, intervalMs);
    timer.unref();
    return timer;
  }
  let next = schedule();
  return async () => {
    stopped = true;
    clearTimeout(next);
    await active;
  };
}
