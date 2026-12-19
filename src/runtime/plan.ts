import { failure, type Failure } from '../core/result.ts';
import type { CustomDecision, PreparedPolicy } from '../core/types.ts';
import type { Adapter, BuildRequest, PreparedRequest, ProviderRequest } from '../providers/contract.ts';
import { customAdapter } from '../providers/custom.ts';
import { jevAdapter } from '../providers/jev.ts';
import { prepareRecipe, type FieldType, type Recipe } from '../recipes/recipe.ts';
import { imageReader } from '../security/images.ts';
import { associate, authorize, encodedImage, isRunInput, own, unsafeId, validField, type Association } from '../security/fields.ts';
import { scheduleFor, type Schedule } from './schedule.ts';
import type { ClientConfig, InputRow, PlanSummary, PreviewRequest, PreviewResult, RunOptions } from './types.ts';

interface Binding {
  name: string;
  path: string;
  scope: 'item' | 'context';
  field: string;
  type: FieldType;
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

// Keep the binary payload only in the adapter's send closure, never in the preview or an error.
function projectRequest(body: PreparedRequest['body'], adapter: Adapter): PreviewRequest['body'] | Failure {
  const state: PreviewRequest['body']['state'] = {};
  let bytes = 0;
  let images = 0;
  for (const [name, value] of Object.entries(body.state)) {
    if (typeof value !== 'object') { state[name] = value; continue; }
    const { type, format, width, height, data } = value;
    state[name] = { type, format, width, height, bytes: data.byteLength };
    bytes += data.byteLength;
    images++;
  }
  const projected = { ...body, state };
  if (adapter.imageOverhead && images) {
    const overhead = adapter.imageOverhead(images);
    if (typeof overhead !== 'number') return overhead;
    bytes += overhead;
  }
  if (adapter.maxBytes && bytes + Buffer.byteLength(JSON.stringify(projected)) > adapter.maxBytes) {
    return failure('INPUT_TOO_LARGE', 'A projected request exceeds the request body limit.');
  }
  return projected;
}

export function planRun(config: ClientConfig, definition: unknown, input: unknown, options: RunOptions): Plan {
  return planInputs(config, prepareRecipe(definition), [input], options);
}

export function planWithDecision(config: ClientConfig, definition: unknown, input: unknown, decide: CustomDecision, options: RunOptions): Plan {
  if (typeof decide !== 'function') return failure('INVALID_ARGUMENTS', 'Provide a trusted synchronous decision function.');
  if (options.record !== undefined || options.recordDir !== undefined) {
    return failure('UNREPLAYABLE_DECISION', 'A host decision cannot be restored from declarative evidence. Record a plain run instead.');
  }
  return planInputs(config, prepareRecipe(definition, decide), [input], options);
}

// Each input owns its context and ID namespace. Requests share a credential, schedule and global indices.
export function planInputs(config: ClientConfig, prepared: ReturnType<typeof prepareRecipe>, inputs: readonly unknown[], options: RunOptions): Plan {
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
  if (prepared.status === 'failed') return prepared;
  const schedule = scheduleFor(options, prepared.recipe);
  if ('error' in schedule) return schedule;
  if (!inputs.length || !inputs.every(isRunInput)) return failure('INVALID_INPUT', 'Expected optional context and a nonempty array of items.');
  const readImage = imageReader(options.allowImageFiles);
  const groups = batches(prepared.recipe, options.idField);
  if (!Array.isArray(groups)) return groups;
  const compiled: { bindings: Binding[]; answers: Batch['answers']; build: BuildRequest }[] = [];
  for (const { bindings, answers, questions } of groups) {
    const build = adapter.prepare(questions);
    if (typeof build !== 'function') return build;
    compiled.push({ bindings, answers, build });
  }
  const required = new Set(groups.flatMap(({ bindings }) => bindings.map(({ path }) => path)));
  const images = [...new Set(groups.flatMap(({ bindings }) => bindings.filter(({ type }) => type === 'image').map(({ path }) => path)))].sort();
  const excluded = new Set<string>();
  let total = 0;
  for (const { context, items } of inputs) {
    total += items.length;
    for (const key of Object.keys(context ?? {})) if (!required.has(`context.${key}`)) excluded.add(`context.${key}`);
    for (const item of items) {
      for (const key of Object.keys(item)) if (!required.has(`item.${key}`)) excluded.add(`item.${key}`);
    }
  }
  const summary: PlanSummary = {
    target: adapter.target, total,
    ...(images.length && { image_fields: images, ...(adapter.experimentalImages && { experimental_images: true as const }) }),
    required_fields: [...required].sort(), excluded_fields: [...excluded].sort(), context_limit: 'unverified',
    schedule: {
      concurrency: schedule.concurrency, rate_limit: schedule.rateLimit ?? null, timeout_ms: schedule.timeoutMs,
      deadline_ms: schedule.deadlineMs ?? null, stream_order: schedule.onItem ? schedule.order : null, retries,
    },
  };
  if (!authorize(summary.required_fields, options.allowFields, config.allowedFields)) {
    return { ...failure('NOT_AUTHORIZED', 'Explicitly allow all required fields for this model.'), plan: summary };
  }
  if (images.length && !authorize(images, options.allowImages)) {
    return { ...failure('NOT_AUTHORIZED', 'Explicitly allow each image field in addition to the field grant.'), plan: summary };
  }
  if (images.length && !adapter.imageFormats?.length) return failure('INCOMPATIBLE_MODEL', 'The provider has not enabled image inputs.');
  const items: PlannedItem[] = [];
  for (const { context = {}, items: rows } of inputs) {
    const origins = associate(rows, options);
    if (!Array.isArray(origins)) return origins;
    if (origins.some(({ id }) => id && unsafeId(id, Boolean(record || recordDir)))) {
      return failure('INVALID_ID', 'Use opaque business IDs, not images or local file paths.');
    }
    for (const origin of origins) {
      const item = rows[origin.index]!;
      const index = items.length;
      const requests = requestsFor(item, context, index, adapter);
      if (!Array.isArray(requests)) return requests;
      items.push({ ...origin, index, requests });
    }
  }
  function requestsFor(item: InputRow, context: InputRow, index: number, target: Adapter) {
    const requests: PlannedItem['requests'] = [];
    for (const { bindings, build, answers } of compiled) {
      const state: ProviderRequest['state'] = {};
      for (const { scope, field, type, name, path } of bindings) {
        const value = own(scope === 'item' ? item : context, field);
        if (type === 'image') {
          const image = readImage(value);
          if ('error' in image) return image;
          if (!target.imageFormats?.includes(image.format)) return failure('INCOMPATIBLE_MODEL', 'Unsupported image format for this provider.');
          if (target.minImageSide && Math.min(image.width, image.height) < target.minImageSide) {
            return failure('INVALID_IMAGE', `Both image dimensions must be at least ${target.minImageSide} pixels.`);
          }
          state[name] = image;
          continue;
        }
        if (encodedImage(value)) return failure('INVALID_IMAGE', 'Use an explicit image field and image permissions.');
        if (typeof value !== type || (type === 'number' && !Number.isFinite(value))) {
          return failure('INVALID_INPUT', `Item ${index} requires ${path} of type ${type}.`);
        }
        state[name] = value as ProviderRequest['state'][string];
      }
      const { body, send } = build(state);
      const projected = projectRequest(body, target);
      if ('error' in projected) return projected;
      requests.push({ request: { index, fields: bindings.map(({ path }) => path), body: projected }, answers, send });
    }
    return requests;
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
