/**
 * createQueue({ handler, maxAttempts = 3 }) -> { push(item), drain() }
 *
 * drain() processes queued items first-in first-out with `await handler(item, attempt)` (attempt starts at 1)
 * and resolves to { done, failed }:
 * - done: items whose handler call succeeded, in the order they succeeded.
 * - failed: { item, error, attempts } for items that threw on attempt maxAttempts; error is the thrown
 *   error's message; attempts is maxAttempts.
 * - An item that throws on an earlier attempt is put back at the END of the queue for its next attempt.
 * - Items pushed while draining (even from inside the handler) are processed in the same drain.
 */
export function createQueue({ handler, maxAttempts = 3 }) {
  const queue = [];
  return {
    push(item) {
      queue.push({ item, attempt: 1 });
    },
    async drain() {
      const done = [];
      const failed = [];
      while (queue.length) {
        const entry = queue.shift();
        try {
          await handler(entry.item, entry.attempt);
          done.push(entry.item);
        } catch (err) {
          if (entry.attempt < maxAttempts) queue.push({ item: entry.item, attempt: entry.attempt + 1 });
          else failed.push({ item: entry.item, error: err instanceof Error ? err.message : String(err), attempts: entry.attempt });
        }
      }
      return { done, failed };
    },
  };
}
