import { createContext } from "./bootstrap.js";
import { loadConfig } from "./config.js";
import { buildApp } from "./http/app.js";
import { deliver } from "./services/webhooks.js";
import { runLoops } from "./worker-loops.js";

const config = loadConfig();
const ctx = await createContext(config, "api");
const app = await buildApp(ctx);

// Without Redis there is no separate worker process: run its loops here.
if (!config.REDIS_URL) {
  ctx.queue.start((id) => deliver(ctx, id).then(() => {}));
  runLoops(ctx, AbortSignal.timeout(2 ** 31 - 1));
}

const close = async () => {
  await app.close();
  await ctx.queue.close();
  await ctx.db.close();
  process.exit(0);
};
process.on("SIGTERM", close);
process.on("SIGINT", close);

await app.listen({ port: config.PORT, host: "0.0.0.0" });
