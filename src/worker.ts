import { createContext } from "./bootstrap.js";
import { loadConfig } from "./config.js";
import { deliver } from "./services/webhooks.js";
import { runLoops } from "./worker-loops.js";

const config = loadConfig();
if (!config.REDIS_URL) {
  console.error("The worker needs REDIS_URL. Without Redis, the API process runs the worker loops itself.");
  process.exit(1);
}
const ctx = await createContext(config, "worker");
const stop = new AbortController();

ctx.queue.start(async (id) => {
  await deliver(ctx, id);
});
runLoops(ctx, stop.signal);
ctx.log.info({ chains: Object.keys(ctx.chains) }, "worker started");

const close = async () => {
  stop.abort();
  await ctx.queue.close();
  await ctx.db.close();
  process.exit(0);
};
process.on("SIGTERM", close);
process.on("SIGINT", close);
