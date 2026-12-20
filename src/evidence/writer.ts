import { createHash, randomUUID } from 'node:crypto';
import { closeSync, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { failure, type Failure } from '../core/result.ts';
import type { ResultRow } from '../core/types.ts';
import type { ExecutionPlan } from '../runtime/plan.ts';
import type { RunStats } from '../runtime/types.ts';
import { evidenceVersion, fingerprints, type EvaluationManifest } from './format.ts';

const flushBytes = 64 * 1024;
export const recordFailure = () => failure('RECORD_FAILED', 'Could not create or complete the requested evidence file.');

export function openEvidence(plan: ExecutionPlan, evaluation?: EvaluationManifest): Writer | Failure | undefined {
  if (!plan.record && !plan.recordDir) return;
  const task = randomUUID();
  const path = plan.record ?? join(plan.recordDir!, `decision-${task}.jsonl`);
  let writer: Writer | undefined;
  try {
    writer = new Writer(path, task);
    const batch_size = plan.summary.schedule.batch_size;
    writer.append({
      type: 'header', version: evidenceVersion(evaluation, batch_size), batch_size, task, total: plan.summary.total,
      provider: plan.summary.target.provider, model: plan.summary.target.model,
      recipe: plan.recipe, ...fingerprints(plan.recipe), evaluation,
    });
    writer.flush();
    return writer;
  } catch (error) {
    writer?.close();
    if (error instanceof Error && 'code' in error) return recordFailure();
    throw error;
  }
}

export class Writer {
  readonly path: string;
  readonly #task: string;
  readonly #fd: number;
  readonly #hash = createHash('sha256');
  readonly #started = performance.now();
  #pending = '';
  #bytes = 0;

  constructor(path: string, task: string) {
    this.path = path;
    this.#task = task;
    this.#fd = openSync(path, 'wx', 0o600);
  }

  append(entry: object) {
    const line = JSON.stringify(entry) + '\n';
    this.#hash.update(line);
    this.#pending += line;
    this.#bytes += Buffer.byteLength(line);
    if (this.#bytes >= flushBytes) this.flush();
  }

  flush() {
    writeFileSync(this.#fd, this.#pending);
    this.#pending = '';
    this.#bytes = 0;
  }

  item({ index, id, judgments, decision }: ResultRow) {
    this.append({ type: 'item', status: 'success', index, id, judgments, decision });
  }

  finish(stats: RunStats, status: 'success' | 'partial' | 'failed' | 'cancelled' | 'timed_out') {
    this.flush();
    const footer = {
      type: 'footer', task: this.#task, status, total: stats.total, succeeded: stats.succeeded,
      failed: stats.failures.length, cancelled: stats.cancelled, not_started: stats.not_started,
      requests: stats.requests, duration_ms: performance.now() - this.#started,
    };
    const digest = this.#hash.update(JSON.stringify(footer)).digest('hex');
    writeFileSync(this.#fd, JSON.stringify({ ...footer, digest }) + '\n');
  }

  close() {
    closeSync(this.#fd);
  }
}
