import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";

export type Handler = (eventId: string, attempt: number) => Promise<void>;

/** Webhook delivery queue: at-least-once, with exponential backoff. */
export interface JobQueue {
  enqueue(eventId: string): Promise<void>;
  start(handler: Handler): void;
  close(): Promise<void>;
}

export const MAX_ATTEMPTS = 10; // about 3 days with the backoff below

/** Delay before retry n (1-based): 30 s, 1 min, 2 min, … capped at 12 h. */
export const backoffMs = (n: number) => Math.min(30_000 * 2 ** (n - 1), 12 * 3_600_000);

export function redisQueue(url: string, password?: string): JobQueue {
  const connection = new Redis(url, { maxRetriesPerRequest: null, ...(password ? { password } : {}) });
  const queue = new Queue("webhooks", { connection });
  let worker: Worker | undefined;
  return {
    async enqueue(eventId) {
      // jobId = event id: enqueueing the same event twice is a no-op.
      await queue.add(
        "deliver",
        { eventId },
        {
          jobId: eventId,
          attempts: MAX_ATTEMPTS,
          backoff: { type: "custom" },
          removeOnComplete: { age: 86_400 },
          removeOnFail: { age: 7 * 86_400 },
        },
      );
    },
    start(handler) {
      worker = new Worker("webhooks", (job) => handler(job.data.eventId, job.attemptsMade + 1), {
        connection,
        concurrency: 20,
        settings: { backoffStrategy: (attempts: number) => backoffMs(attempts) },
      });
    },
    async close() {
      await worker?.close();
      await queue.close();
      connection.disconnect();
    },
  };
}

/**
 * In-process queue with the same semantics, for tests and single-node
 * development. `delay` maps a retry number to milliseconds.
 */
export function memoryQueue(delay: (n: number) => number = () => 5): JobQueue & { idle(): Promise<void> } {
  let handler: Handler | undefined;
  const seen = new Set<string>();
  const inflight = new Set<Promise<void>>();
  let closed = false;

  const run = (id: string, attempt: number): void => {
    if (closed || !handler) return;
    const p = handler(id, attempt)
      .catch(async () => {
        if (attempt >= MAX_ATTEMPTS || closed) return;
        await new Promise((r) => setTimeout(r, delay(attempt)));
        run(id, attempt + 1);
      })
      .finally(() => inflight.delete(p));
    inflight.add(p);
  };

  return {
    async enqueue(id) {
      if (seen.has(id)) return;
      seen.add(id);
      run(id, 1);
    },
    start(h) {
      handler = h;
    },
    async close() {
      closed = true;
    },
    async idle() {
      while (inflight.size) await Promise.all([...inflight]);
    },
  };
}
