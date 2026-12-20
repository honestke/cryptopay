import type { Ctx } from "./services/context.js";
import { expireInvoices, scanChain } from "./services/watcher.js";
import { dispatchPending } from "./services/webhooks.js";

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    });
  });

/** Runs fn every `everyMs` until aborted; errors are logged, never fatal. */
async function every(ctx: Ctx, name: string, everyMs: number, signal: AbortSignal, fn: () => Promise<unknown>) {
  while (!signal.aborted) {
    try {
      await fn();
    } catch (err) {
      ctx.log.error({ err, loop: name }, "background loop failed");
    }
    await sleep(everyMs, signal);
  }
}

/** The worker's background loops: chain scanning, expiry and the webhook outbox. */
export function runLoops(ctx: Ctx, signal: AbortSignal) {
  for (const chain of Object.keys(ctx.chains)) {
    void every(ctx, `scan:${chain}`, 10_000, signal, async () => {
      // Catch up quickly after downtime: keep scanning while there are blocks behind.
      for (let i = 0; i < 20 && !signal.aborted; i++) {
        const r = await scanChain(ctx, chain);
        if (!r) break;
        await dispatchPending(ctx);
      }
    });
  }
  void every(ctx, "expire", 30_000, signal, () => expireInvoices(ctx));
  void every(ctx, "outbox", 5_000, signal, () => dispatchPending(ctx));
}
