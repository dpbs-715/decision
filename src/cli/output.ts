import type { Output, ResultRow } from '../core/types.ts';
import type { RunResult, RunStats } from '../runtime/types.ts';

// Await the write callback so a slow pipe holds a scheduler slot rather than queuing unbounded output.
export function writeLine(value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify(value) + '\n', (error) => error ? reject(error) : resolve());
  });
}

export function* buckets(output: Output): Generator<[string[], ResultRow[]]> {
  if ('items' in output) yield [[], output.items];
  if ('groups' in output) {
    for (const [state, rows] of Object.entries(output.groups)) yield [['groups', state], rows];
  }
  if ('single' in output) {
    for (const [label, rows] of Object.entries(output.single.matched)) yield [['single', 'matched', label], rows];
    for (const state of ['no_match', 'uncertain', 'conflict'] as const) yield [['single', state], output.single[state]];
  }
  if ('multiple' in output) {
    for (const [label, groups] of Object.entries(output.multiple)) {
      for (const [state, rows] of Object.entries(groups)) yield [['multiple', label, state], rows];
    }
  }
}

function requestCounts({ judgment_count, requests }: RunStats) {
  return { judgment_count, request_count: requests.length, attempts: requests.reduce((n, r) => n + r.attempts, 0) };
}

export async function renderJsonl(result: RunResult, streamed: boolean) {
  if ('error' in result) {
    if (!result.execution) return { type: 'summary', ...result };
    const { total, succeeded, failures, not_started, cancelled, record } = result.execution;
    return { type: 'summary', status: result.status, error: result.error, total, succeeded,
      failed: failures.length, not_started, cancelled, record, ...requestCounts(result.execution), execution: { model: result.execution.model } };
  }
  if (!streamed) {
    for (const [group, rows] of buckets(result)) {
      for (const row of rows) await writeLine({ type: 'item', status: 'success', ...(group.length && { group }), ...row });
    }
    for (const item of result.failures) await writeLine({ type: 'item', status: 'failed', ...item });
  }
  const { status, source, model, total, succeeded, completeness, failures, record } = result;
  return { type: 'summary', status, source, model, total, succeeded, failed: failures.length, completeness, record, ...requestCounts(result) };
}
