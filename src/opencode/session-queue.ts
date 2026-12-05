/**
 * Lightweight per-key asynchronous operation queue.
 *
 * Operations enqueued under the same key are serialized strictly FIFO, while
 * operations under different keys run in full parallel. Entries are removed as
 * soon as their tail settles, so an idle queue holds no payloads and the map
 * can never grow without bound.
 *
 * This is the primitive used to keep two concurrent `opencode_prompt` calls on
 * the same `session_id` from clobbering each other's `switchModel` /
 * `switchAgent` pre-flight or cross-wiring their waiters.
 */

const swallow = (): void => undefined;

export class SessionOperationQueue {
  readonly #tails = new Map<string, Promise<void>>();
  #pending = 0;

  /** Number of keys currently holding queued/running work. */
  get size(): number {
    return this.#tails.size;
  }

  /** Number of enqueued operations that have not settled yet. */
  get pending(): number {
    return this.#pending;
  }

  has(key: string): boolean {
    return this.#tails.has(key);
  }

  /**
   * Serializes `task` behind every previously enqueued task for `key`.
   * The returned promise settles with the task's own result (including its
   * rejection); queue bookkeeping never leaks a rejection.
   */
  enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(key) ?? Promise.resolve();
    // `previous` is always a swallowed tail, so it never rejects.
    const run = previous.then(task);
    const tail = run.then(swallow, swallow);
    this.#tails.set(key, tail);
    this.#pending += 1;

    void tail.then(() => {
      this.#pending -= 1;
      // Only the newest tail may remove the key: a newer task may already have
      // replaced it while this one was settling.
      if (this.#tails.get(key) === tail) {
        this.#tails.delete(key);
      }
    });

    return run;
  }
}
