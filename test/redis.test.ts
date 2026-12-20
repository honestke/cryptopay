import { describe, expect, it } from "vitest";
import { redisQueue } from "../src/queue.js";

// Runs in CI against a real Redis (TEST_REDIS_URL); skipped otherwise.
describe.skipIf(!process.env.TEST_REDIS_URL)("Redis queue (BullMQ)", () => {
  it("delivers each event once even if enqueued twice", async () => {
    const q = redisQueue(process.env.TEST_REDIS_URL!);
    const seen: string[] = [];
    const done = new Promise<void>((resolve) => {
      q.start(async (id) => {
        seen.push(id);
        resolve();
      });
    });
    const id = `test-${Date.now()}`;
    await q.enqueue(id);
    await q.enqueue(id);
    await done;
    await new Promise((r) => setTimeout(r, 500));
    await q.close();
    expect(seen).toEqual([id]);
  });
});
