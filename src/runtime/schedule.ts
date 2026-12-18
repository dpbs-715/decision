import { setTimeout as sleep } from 'node:timers/promises';
import { failure, type Failure } from '../core/result.ts';
import type { Recipe } from '../recipes/recipe.ts';
import type { RunOptions, SchedulingOptions, StreamItem } from './types.ts';

const maxConcurrency = 32;
const maxTimerMs = 2 ** 31 - 1;
const defaultTimeoutMs = 10_000;

export interface Schedule extends SchedulingOptions {
  concurrency: number;
  timeoutMs: number;
  order: 'completion' | 'input';
}

export function scheduleFor(options: RunOptions, recipe: Recipe): Schedule | Failure {
  const { concurrency = 1, rateLimit, timeoutMs = defaultTimeoutMs, deadlineMs, order, signal, onItem } = options;
  const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
  if (!positive(concurrency) || concurrency > maxConcurrency ||
      (rateLimit !== undefined && !positive(rateLimit)) ||
      [timeoutMs, deadlineMs].some((n) => n !== undefined && (!positive(n) || n > maxTimerMs)) ||
      (signal !== undefined && !(signal instanceof AbortSignal))) {
    return failure('INVALID_ARGUMENTS', 'Use concurrency 1–32, a positive integer rate, and valid positive millisecond durations.');
  }
  if (order !== undefined && (!onItem || !['completion', 'input'].includes(order))) {
    return failure('INVALID_ARGUMENTS', 'Order requires streaming and must be input or completion.');
  }
  if (onItem !== undefined && (typeof onItem !== 'function' || options.mode !== 'best-effort' ||
      recipe.output?.sort?.length || recipe.output?.limits)) {
    return failure('INVALID_ARGUMENTS', 'Streaming requires best effort without sorting or group limits.');
  }
  return {
    concurrency, timeoutMs, order: order ?? 'completion',
    ...(rateLimit && { rateLimit }), ...(deadlineMs && { deadlineMs }), ...(signal && { signal }), ...(onItem && { onItem }),
  };
}

// One cancellation owner for requests, queued attempts, backoff and the output sink.
export class RunControl {
  readonly #controller = new AbortController();
  readonly signal = this.#controller.signal;
  readonly #external: AbortSignal | undefined;
  readonly #end: number;
  readonly #timer: NodeJS.Timeout | undefined;
  readonly #interval: number;
  #nextStart = 0;
  #stopped?: Failure;
  #cancel = () => this.stop(failure('CANCELLED', 'Execution was cancelled.'));
  #expire = () => this.stop(failure('DEADLINE_EXCEEDED', 'The total deadline expired.'));

  constructor({ signal, deadlineMs, rateLimit }: Schedule) {
    this.#external = signal;
    this.#interval = rateLimit ? 1000 / rateLimit : 0;
    this.#end = deadlineMs ? performance.now() + deadlineMs : Infinity;
    if (signal?.aborted) this.#cancel();
    else signal?.addEventListener('abort', this.#cancel, { once: true });
    if (deadlineMs) this.#timer = setTimeout(this.#expire, deadlineMs);
  }

  get stopped() {
    if (!this.#stopped && performance.now() >= this.#end) this.#expire();
    return this.#stopped;
  }

  stop(reason: Failure) {
    if (this.#stopped) return;
    this.#stopped = reason;
    this.#controller.abort();
  }

  dispose() {
    clearTimeout(this.#timer);
    this.#external?.removeEventListener('abort', this.#cancel);
  }

  async wait(ms: number) {
    try {
      await sleep(Math.ceil(ms), undefined, { signal: this.signal });
    } catch (error) {
      if (!this.signal.aborted) throw error;
    }
  }

  // Recheck after waking: several workers can be waiting for the same start slot.
  async permit() {
    while (!this.stopped) {
      const now = performance.now();
      if (now >= this.#nextStart) {
        this.#nextStart = now + this.#interval;
        return;
      }
      await this.wait(this.#nextStart - now);
    }
  }
}

// A worker keeps its slot until its result is consumed, including any wait for input order.
// This bounds both the reorder buffer and pending writes by concurrency.
export async function schedule<T>(items: readonly T[], options: Schedule, control: RunControl,
  processItem: (item: T) => Promise<StreamItem | undefined>) {
  let next = 0;
  let expected = 0;
  const waiting = new Map<number, { event: StreamItem; release: () => void }>();
  let draining = false;
  async function drain() {
    if (draining) return;
    draining = true;
    try {
      while (waiting.size && !control.stopped) {
        const index = options.order === 'input' ? expected : waiting.keys().next().value!;
        const entry = waiting.get(index);
        if (!entry) break;
        await options.onItem!(entry.event);
        waiting.delete(index);
        expected++;
        entry.release();
      }
    } catch {
      control.stop(failure('OUTPUT_FAILED', 'Could not deliver a streamed item.'));
    } finally {
      draining = false;
    }
  }
  function releaseAll() {
    for (const entry of waiting.values()) entry.release();
    waiting.clear();
  }
  async function worker() {
    while (next < items.length && !control.stopped) {
      const event = await processItem(items[next++]!);
      if (!control.stopped && options.onItem && event) {
        const { promise, resolve } = Promise.withResolvers<void>();
        waiting.set(event.index, { event, release: resolve });
        void drain();
        await promise;
      }
    }
  }
  control.signal.addEventListener('abort', releaseAll, { once: true });
  const workers = Array.from({ length: Math.min(options.concurrency, items.length) }, worker);
  try {
    await Promise.all(workers);
  } catch (error) {
    // Do not close shared output while another worker can still finalize an item.
    control.stop(failure('INTERNAL_ERROR', 'A worker failed.'));
    await Promise.allSettled(workers);
    throw error;
  } finally {
    control.signal.removeEventListener('abort', releaseAll);
  }
}
