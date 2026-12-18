import { posix, win32 } from 'node:path';
import { failure, type Failure } from '../core/result.ts';
import type { PreparedPolicy } from '../core/types.ts';
import type { Adapter, BuildRequest, PreparedRequest, ProviderRequest } from '../providers/contract.ts';
import { customAdapter } from '../providers/custom.ts';
import { jevAdapter } from '../providers/jev.ts';
import { prepareRecipe, type Recipe } from '../recipes/recipe.ts';
import { associate, authorize, isRunInput, own, validField, type Association } from '../security/fields.ts';
import { scheduleFor, type Schedule } from './schedule.ts';
import type { ClientConfig, PlanSummary, PreviewRequest, PreviewResult, RunOptions } from './types.ts';

interface Binding {
  name: string;
  path: string;
  scope: 'item' | 'context';
  field: string;
  type: 'string' | 'number' | 'boolean';
}
interface Batch {
  bindings: Binding[];
  questions: ProviderRequest['questions'];
  answers: { key: string; name: string }[];
}
export interface PlannedItem extends Association {
  requests: { request: PreviewRequest; answers: Batch['answers']; send: PreparedRequest['send'] }[];
}
export interface ExecutionPlan {
  status: 'success';
  summary: PlanSummary;
  connect: Adapter['connect'];
  items: PlannedItem[];
  policy: PreparedPolicy;
  recipe: Recipe;
  schedule: Schedule;
  record?: string;
  recordDir?: string;
  mode: 'strict' | 'best-effort';
  retries: number;
}
export type Plan = ExecutionPlan | (Failure & { plan?: PlanSummary });

function batches(recipe: Recipe, idField?: string): Batch[] | Failure {
  const groups = new Map<string, Batch>();
  for (const [name, judgment] of Object.entries(recipe.judgments)) {
    const { state, ...question } = judgment;
    const entries = Object.entries(state ?? {}).sort(([a], [b]) => a.localeCompare(b));
    if (!entries.length) return failure('INVALID_RECIPE', 'Each live judgment requires explicit state bindings.');
    // Only identical views of the same item may share the provider's state.
    const signature = JSON.stringify(entries);
    let batch = groups.get(signature);
    if (!batch) {
      const bindings: Binding[] = [];
      for (const [alias, path] of entries) {
        const [scope, field] = path.split('.') as ['context' | 'item', string];
        if (!validField(alias) || !validField(field) || (scope === 'item' && [idField, 'id', 'index'].includes(field))) {
          return failure('INVALID_FIELD', 'Identity, credential and reference fields cannot be sent.');
        }
        bindings.push({ name: alias, path, scope, field, type: recipe.input![scope]![field]! });
      }
      batch = { bindings, answers: [], questions: {} };
      groups.set(signature, batch);
    }
    const key = `q${batch.answers.length}`;
    batch.questions[key] = question;
    batch.answers.push({ key, name });
  }
  return [...groups.values()];
}

export function planRun(config: ClientConfig, definition: unknown, input: unknown, options: RunOptions): Plan {
  const adapter = config.provider === undefined ? jevAdapter(config) : customAdapter(config);
  if ('error' in adapter) return adapter;
  const { mode = 'strict', retries = 2, record, recordDir } = options;
  if ((record !== undefined && recordDir !== undefined) ||
      [record, recordDir].some((path) => path !== undefined && (typeof path !== 'string' || !path.trim()))) {
    return failure('INVALID_ARGUMENTS', 'Select one nonempty record path or directory.');
  }
  if (!['strict', 'best-effort'].includes(mode) || !Number.isInteger(retries) || retries < 0 || retries > 2) {
    return failure('INVALID_ARGUMENTS', 'Select strict or best-effort mode and zero to two retries.');
  }
  const prepared = prepareRecipe(structuredClone(definition));
  if (prepared.status === 'failed') return prepared;
  const schedule = scheduleFor(options, prepared.recipe);
  if ('error' in schedule) return schedule;
  if (!isRunInput(input)) return failure('INVALID_INPUT', 'Expected optional context and a nonempty array of items.');
  const groups = batches(prepared.recipe, options.idField);
  if (!Array.isArray(groups)) return groups;
  const compiled: { bindings: Binding[]; answers: Batch['answers']; build: BuildRequest }[] = [];
  for (const { bindings, answers, questions } of groups) {
    const build = adapter.prepare(questions);
    if (typeof build !== 'function') return build;
    compiled.push({ bindings, answers, build });
  }
  const required = new Set(groups.flatMap(({ bindings }) => bindings.map(({ path }) => path)));
  const excluded = new Set<string>();
  const context = input.context ?? {};
  for (const key of Object.keys(context)) if (!required.has(`context.${key}`)) excluded.add(`context.${key}`);
  for (const item of input.items) {
    for (const key of Object.keys(item)) if (!required.has(`item.${key}`)) excluded.add(`item.${key}`);
  }
  const summary: PlanSummary = {
    target: adapter.target, total: input.items.length,
    required_fields: [...required].sort(), excluded_fields: [...excluded].sort(), context_limit: 'unverified',
    schedule: {
      concurrency: schedule.concurrency, rate_limit: schedule.rateLimit ?? null, timeout_ms: schedule.timeoutMs,
      deadline_ms: schedule.deadlineMs ?? null, stream_order: schedule.onItem ? schedule.order : null, retries,
    },
  };
  if (!authorize(summary.required_fields, options.allowFields, config.allowedFields)) {
    return { ...failure('NOT_AUTHORIZED', 'Explicitly allow all required fields for this model.'), plan: summary };
  }
  const origins = associate(input.items, options);
  if (!Array.isArray(origins)) return origins;
  if ((record || recordDir) && origins.some(({ id }) => id && (posix.isAbsolute(id) || win32.isAbsolute(id)))) {
    return failure('INVALID_ID', 'Use opaque business IDs, not absolute file paths, when recording evidence.');
  }
  const items: PlannedItem[] = [];
  for (const origin of origins) {
    const { index } = origin;
    const item = input.items[index]!;
    const requests: PlannedItem['requests'] = [];
    for (const { bindings, build, answers } of compiled) {
      const state: ProviderRequest['state'] = {};
      for (const { scope, field, type, name, path } of bindings) {
        const value = own(scope === 'item' ? item : context, field);
        if (typeof value !== type || (type === 'number' && !Number.isFinite(value))) {
          return failure('INVALID_INPUT', `Item ${index} requires ${path} of type ${type}.`);
        }
        state[name] = value as ProviderRequest['state'][string];
      }
      const { body, send } = build(state);
      if (adapter.maxBytes && Buffer.byteLength(JSON.stringify(body)) > adapter.maxBytes) {
        return failure('INPUT_TOO_LARGE', `Item ${index} exceeds the request body limit.`);
      }
      requests.push({ request: { index, fields: bindings.map(({ path }) => path), body }, answers, send });
    }
    items.push({ ...origin, requests });
  }
  return {
    status: 'success', policy: prepared.policy, recipe: prepared.recipe, connect: adapter.connect,
    items, summary, mode, retries, schedule,
    ...(record && { record }), ...(recordDir && { recordDir }),
  };
}

export function preview(plan: Plan): PreviewResult {
  if (plan.status === 'failed') return plan;
  return {
    status: 'success', source: 'preview', ...plan.summary,
    requests: plan.items.flatMap((item) => item.requests.map(({ request }) => request)),
  };
}
