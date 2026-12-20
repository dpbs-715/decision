import { failure, type Failure } from '../core/result.ts';
import type { ResultRow } from '../core/types.ts';
import type { EvaluationManifest } from '../evidence/format.ts';
import { openEvidence, recordFailure, type Writer } from '../evidence/writer.ts';
import type { Association } from '../security/fields.ts';
import type { ExecutionPlan, Plan, PlannedBatch } from './plan.ts';
import { RunControl, schedule } from './schedule.ts';
import type { RequestStats, RunResult, RunStats, StreamItem } from './types.ts';

const maxRetryDelayMs = 60_000;

async function sendWithRetry({ send, request }: PlannedBatch['requests'][number], { plan, control }: Task, stats: RequestStats) {
  for (;;) {
    await control.permit(request.estimated_tokens);
    if (control.stopped) return control.stopped;
    stats.attempts++;
    const response = await send(control.signal, plan.schedule.timeoutMs);
    if (control.stopped) return control.stopped;
    if (response.status === 'success') return response;
    const delay = 'retryAfterMs' in response ? response.retryAfterMs : undefined;
    if (delay === undefined || !Number.isFinite(delay) || delay > maxRetryDelayMs || stats.attempts > plan.retries) {
      return { status: response.status, error: response.error };
    }
    const backoff = 250 * 2 ** (stats.attempts - 1) * (1 + Math.random());
    await control.wait(Math.max(delay, backoff));
  }
}

interface Task {
  plan: ExecutionPlan;
  control: RunControl;
  execution: RunStats;
}

async function judge(batch: PlannedBatch, task: Task) {
  const { execution } = task;
  const judgments = batch.items.map(() => new Map<string, number | string>());
  for (const planned of batch.requests) {
    const { index, indices } = planned.request;
    const info: RequestStats = { index, ...(indices && { indices }), attempts: 0 };
    execution.requests.push(info);
    const response = await sendWithRetry(planned, task, info);
    if (response.status === 'failed') return response;
    info.model = response.model;
    if (response.usage) info.usage = response.usage;
    execution.judgment_count += response.values.size;
    for (const { key, name, offset } of planned.answers) {
      const { value, ...details } = response.values.get(key)!;
      judgments[offset]!.set(name, value);
      if (details.probabilities || details.confidence !== undefined) {
        if (indices) {
          info.item_distributions ??= {};
          const member = indices[offset]!;
          info.item_distributions[member] ??= Object.create(null);
          info.item_distributions[member]![name] = details;
        } else {
          info.distributions ??= Object.create(null) as NonNullable<RequestStats['distributions']>;
          info.distributions[name] = details;
        }
      }
    }
  }
  return judgments;
}

function terminalStatus(reason: Failure) {
  if (reason.error.code === 'CANCELLED') return 'cancelled';
  if (reason.error.code === 'DEADLINE_EXCEEDED') return 'timed_out';
  return 'failed';
}

type Unfinished = Extract<RunResult, { error: unknown }>;
type RowResult = Unfinished | { status: 'success' | 'partial'; execution: RunStats; rows: ResultRow[] };

function interrupted(reason: Failure, execution: RunStats, rows: ResultRow[]): Unfinished {
  const completed = rows.map(({ index, id, judgments }) => ({ index, ...(id !== undefined && { id }), judgments }));
  // Retrying one rejected request is not the same as resubmitting prior paid work.
  const retryable = reason.error.code === 'TEMPORARY_FAILURE' && execution.requests.length === 1;
  return { status: terminalStatus(reason), error: { ...reason.error, retryable }, execution, completed };
}

async function runItems(task: Task, writer?: Writer): Promise<RowResult> {
  const { plan, control, execution } = task;
  const rows: ResultRow[] = [];
  const finalized = new Set<number>();
  let writeFailed = false;
  function record(write: (target: Writer) => void) {
    if (!writer || writeFailed) return;
    try {
      write(writer);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error)) throw error;
      writeFailed = true;
      control.stop(recordFailure());
    }
  }

  function finalize(item: Association, result: ResultRow | Failure): StreamItem | undefined {
    const { index, id, fields } = item;
    finalized.add(index);
    if ('error' in result) {
      const entry = { index, ...(id !== undefined && { id }), code: result.error.code };
      execution.failures.push(entry);
      if (plan.mode === 'strict' || entry.code === 'ACCESS_DENIED') control.stop(result);
      const event = { type: 'item', status: 'failed', ...entry } as const;
      record((target) => target.append(event));
      return event;
    }
    execution.succeeded++;
    rows.push(result);
    record((target) => target.item(result));
    if (fields) result.fields = fields;
    if (plan.schedule.onItem) return { type: 'item', status: 'success', ...structuredClone(result) };
  }

  async function processBatch(batch: PlannedBatch) {
    const judged = await judge(batch, task);
    if (control.stopped) return;
    const events: StreamItem[] | undefined = plan.schedule.onItem ? [] : undefined;
    for (const [offset, item] of batch.items.entries()) {
      let result: ResultRow | Failure;
      if (Array.isArray(judged)) {
        if (control.stopped) break;
        const { index, id } = item;
        const row = { index, ...(id !== undefined && { id }), judgments: Object.fromEntries(judged[offset]!) };
        result = plan.policy.compute(row) ?? row;
      } else {
        // A rejected or malformed request fails every member, even when strict mode stops peers.
        result = judged;
      }
      const event = finalize(item, result);
      if (event) events?.push(event);
    }
    return events;
  }

  try {
    await schedule(plan.batches, plan.schedule, control, processBatch);
    execution.requests = execution.requests.filter((info) => info.attempts > 0);
    const started = new Set(execution.requests.flatMap((info) => info.indices ?? [info.index]));
    for (const batch of plan.batches) {
      for (const { index, id } of batch.items) {
        if (finalized.has(index)) continue;
        const status = started.has(index) ? 'cancelled' : 'not_started';
        execution[status]++;
        record((target) => target.append({ type: 'item', status, index, id }));
      }
    }
    rows.sort((a, b) => a.index - b.index);
    execution.failures.sort((a, b) => a.index - b.index);
    if (!rows.length) control.stop(failure('RUN_FAILED', 'No items could be judged.'));
    const status = control.stopped ? terminalStatus(control.stopped) : execution.failures.length ? 'partial' : 'success';
    record((target) => target.finish(execution, status));
  } finally {
    try { writer?.close(); } catch { control.stop(recordFailure()); }
  }
  if (control.stopped) return interrupted(control.stopped, execution, rows);
  return { status: execution.failures.length ? 'partial' : 'success', execution, rows };
}

export async function execute(plan: Plan): Promise<RunResult> {
  if (plan.status === 'failed') return plan;
  const result = await executeRows(plan);
  if ('error' in result) return result;
  const outcome = result.status === 'partial'
    ? { status: 'partial', completeness: 'incomplete' } as const
    : { status: 'success', completeness: 'complete' } as const;
  return { ...result.execution, ...outcome, ...plan.policy.project(result.rows) };
}

export async function executeRows(plan: ExecutionPlan, evaluation?: EvaluationManifest): Promise<RowResult> {
  const { model, provider } = plan.summary.target;
  const execution: RunStats = {
    source: 'model', provider, model, total: plan.summary.total, judgment_count: 0,
    succeeded: 0, failures: [], requests: [], not_started: 0, cancelled: 0,
  };
  const control = new RunControl(plan.schedule);
  try {
    if (control.stopped) return interrupted(control.stopped, { ...execution, not_started: execution.total }, []);
    const error = plan.connect?.();
    if (error) return error;
    const writer = openEvidence(plan, evaluation);
    if (writer && 'error' in writer) return { ...writer, execution: { ...execution, not_started: execution.total } };
    if (writer) execution.record = writer.path;
    return await runItems({ plan, execution, control }, writer);
  } finally {
    control.dispose();
  }
}
