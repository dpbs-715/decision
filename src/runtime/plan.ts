import { failure, type Failure } from '../core/result.ts';
import type { CustomDecision, PreparedPolicy } from '../core/types.ts';
import type { Adapter, AnswerTarget, BuildRequest, PreparedRequest, ProviderRequest, ScalarFields } from '../providers/contract.ts';
import { customAdapter } from '../providers/custom.ts';
import { jevAdapter } from '../providers/jev.ts';
import { prepareRecipe, type FieldType, type Recipe } from '../recipes/recipe.ts';
import { imageReader } from '../security/images.ts';
import { associate, authorize, encodedImage, isRunInput, own, unsafeId, validField, type Association } from '../security/fields.ts';
import { automaticLimits, scheduleFor, workerCount, type Schedule } from './schedule.ts';
import type { ClientConfig, InputRow, PlanSummary, PreviewRequest, PreviewResult, RunInput, RunOptions } from './types.ts';

interface Binding {
  name: string;
  path: string;
  scope: 'item' | 'context';
  field: string;
  type: FieldType;
}
interface QuestionGroup {
  bindings: Binding[];
  questions: ProviderRequest['questions'];
  answers: AnswerTarget[];
}
export interface PlannedBatch {
  items: Association[];
  requests: { request: PreviewRequest; answers: AnswerTarget[]; send: PreparedRequest['send'] }[];
}
export interface ExecutionPlan {
  status: 'success';
  summary: PlanSummary;
  connect: Adapter['connect'];
  batches: PlannedBatch[];
  policy: PreparedPolicy;
  recipe: Recipe;
  schedule: Schedule;
  record?: string;
  recordDir?: string;
  mode: 'strict' | 'best-effort';
  retries: number;
}
export type Plan = ExecutionPlan | (Failure & { plan?: PlanSummary });

function questionGroups(recipe: Recipe, idField?: string): QuestionGroup[] | Failure {
  const groups = new Map<string, QuestionGroup>();
  for (const [name, judgment] of Object.entries(recipe.judgments)) {
    const { state, ...question } = judgment;
    const entries = Object.entries(state ?? {}).sort(([a], [b]) => a.localeCompare(b));
    if (!entries.length) return failure('INVALID_RECIPE', 'Each live judgment requires explicit state bindings.');
    const signature = JSON.stringify(entries);
    let group = groups.get(signature);
    if (!group) {
      const bindings: Binding[] = [];
      for (const [alias, path] of entries) {
        const [scope, field] = path.split('.') as ['context' | 'item', string];
        if (!validField(alias) || !validField(field) || (scope === 'item' && [idField, 'id', 'index'].includes(field))) {
          return failure('INVALID_FIELD', 'Identity, credential and reference fields cannot be sent.');
        }
        bindings.push({ name: alias, path, scope, field, type: recipe.input![scope]![field]! });
      }
      group = { bindings, answers: [], questions: {} };
      groups.set(signature, group);
    }
    const key = `q${group.answers.length}`;
    group.questions[key] = question;
    group.answers.push({ key, name, offset: 0 });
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

function scalar(row: InputRow, { field, path, type }: Binding, index: number) {
  const value = own(row, field);
  if (encodedImage(value)) return failure('INVALID_IMAGE', 'Use an explicit image field and image permissions.');
  if (typeof value !== type || (type === 'number' && !Number.isFinite(value))) {
    return failure('INVALID_INPUT', `Item ${index} requires ${path} of type ${type}.`);
  }
  return value as ScalarFields[string];
}

// This projection runs only after the same field grants and ceilings as ordinary state.
function projectScalars(bindings: Binding[], row: InputRow, index: number) {
  const fields: ScalarFields = {};
  for (const binding of bindings) {
    const value = scalar(row, binding, index);
    if (typeof value === 'object') return value;
    fields[binding.name] = value;
  }
  return { fields };
}

type PlanCase = (input: RunInput, origins: Association[], batches: PlannedBatch[]) => Failure | undefined;
function nativePlanner(groups: QuestionGroup[], adapter: Adapter, requested: number | 'auto', tokenRateLimit?: number): PlanCase | Failure {
  const pack = adapter.batch;
  if (!pack) return failure('INCOMPATIBLE_MODEL', 'Only Jev supports native candidate batching.');
  if (groups.length !== 1 || groups[0]!.bindings.some(({ type }) => type === 'image')) {
    return failure('INVALID_ARGUMENTS', 'Native batches require identical scalar state bindings for all judgments.');
  }
  const { bindings, answers, questions } = groups[0]!;
  if (bindings.some(({ field }) => /^(?:file|local)?path$/i.test(field.replace(/[_-]/g, '')))) {
    return failure('INVALID_FIELD', 'Keep file paths in local return fields, not native batch inputs.');
  }
  const shared = bindings.filter(({ scope }) => scope === 'context');
  const local = bindings.filter(({ scope }) => scope === 'item');
  if (!local.length) return failure('INVALID_ARGUMENTS', 'Native batches require at least one candidate field.');
  const templates = answers.map(({ key, name }) => ({ name, definition: questions[key]! }));
  return ({ context = {}, items }, origins, batches) => {
    const common = projectScalars(shared, context, origins[0]!.index);
    if ('error' in common) return common;
    const candidates: ScalarFields[] = [];
    for (const [i, row] of items.entries()) {
      const candidate = projectScalars(local, row, origins[i]!.index);
      if ('error' in candidate) return candidate;
      candidates.push(candidate.fields);
    }
    const batchSize = requested === 'auto' ? automaticLimits(items.length).batchSize : requested;
    const packed = pack({ state: common.fields, candidates, questions: templates, batchSize, ...(tokenRateLimit && { tokenRateLimit }) });
    if (!Array.isArray(packed)) return packed;
    let start = 0;
    for (const { body, count, send, answers, estimatedTokens } of packed) {
      const members = origins.slice(start, start + count);
      start += count;
      const projected = projectRequest(body, adapter);
      if ('error' in projected) return projected;
      const request = {
        index: members[0]!.index, indices: members.map(({ index }) => index), estimated_tokens: estimatedTokens,
        fields: bindings.map(({ path }) => path), body: projected,
      };
      batches.push({ items: members, requests: [{ request, answers, send }] });
    }
  };
}

function singlePlanner(groups: QuestionGroup[], adapter: Adapter, options: RunOptions): PlanCase | Failure {
  const readImage = imageReader(options.allowImageFiles);
  const compiled: { bindings: Binding[]; answers: AnswerTarget[]; build: BuildRequest }[] = [];
  for (const { bindings, answers, questions } of groups) {
    const build = adapter.prepare(questions);
    if (typeof build !== 'function') return build;
    compiled.push({ bindings, answers, build });
  }
  return ({ context = {}, items }, origins, batches) => {
    for (const [i, origin] of origins.entries()) {
      const requests: PlannedBatch['requests'] = [];
      const { index } = origin;
      for (const { bindings, build, answers } of compiled) {
        const state: ProviderRequest['state'] = {};
        for (const binding of bindings) {
          const { scope, field, type, name } = binding;
          const row = scope === 'item' ? items[i]! : context;
          if (type !== 'image') {
            const value = scalar(row, binding, index);
            if (typeof value === 'object') return value;
            state[name] = value;
            continue;
          }
          const image = readImage(own(row, field));
          if ('error' in image) return image;
          if (!adapter.imageFormats?.includes(image.format)) return failure('INCOMPATIBLE_MODEL', 'Unsupported image format for this provider.');
          if (adapter.minImageSide && Math.min(image.width, image.height) < adapter.minImageSide) {
            return failure('INVALID_IMAGE', `Both image dimensions must be at least ${adapter.minImageSide} pixels.`);
          }
          state[name] = image;
        }
        const { body, send } = build(state);
        const projected = projectRequest(body, adapter);
        if ('error' in projected) return projected;
        requests.push({ request: { index, fields: bindings.map(({ path }) => path), body: projected }, answers, send });
      }
      batches.push({ items: [origin], requests });
    }
  };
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
  const { mode = 'strict', retries = 2, record, recordDir, batchSize = 1 } = options;
  if ((record !== undefined && recordDir !== undefined) ||
      [record, recordDir].some((path) => path !== undefined && (typeof path !== 'string' || !path.trim()))) {
    return failure('INVALID_ARGUMENTS', 'Select one nonempty record path or directory.');
  }
  if (!['strict', 'best-effort'].includes(mode) || !Number.isInteger(retries) || retries < 0 || retries > 2) {
    return failure('INVALID_ARGUMENTS', 'Select strict or best-effort mode and zero to two retries.');
  }
  if (batchSize !== 'auto' && (!Number.isSafeInteger(batchSize) || batchSize < 1 || (batchSize === 1 && options.tokenRateLimit !== undefined))) {
    return failure('INVALID_ARGUMENTS', 'Use auto or a positive integer batch size. A token rate limit requires native batching.');
  }
  if (prepared.status === 'failed') return prepared;
  if (!inputs.length || !inputs.every(isRunInput)) return failure('INVALID_INPUT', 'Expected optional context and a nonempty array of items.');
  // Cases pack independently, but the worker pool and the evidence ceiling span the run.
  const largestCase = inputs.reduce((max, input) => Math.max(max, input.items.length), 0);
  const maxBatchSize = batchSize === 'auto' ? automaticLimits(largestCase).batchSize : batchSize;
  const schedule = scheduleFor(options, prepared.recipe, largestCase);
  if ('error' in schedule) return schedule;
  const groups = questionGroups(prepared.recipe, options.idField);
  if (!Array.isArray(groups)) return groups;
  const planCase = batchSize === 1 ? singlePlanner(groups, adapter, options) : nativePlanner(groups, adapter, batchSize, schedule.tokenRateLimit);
  if (typeof planCase !== 'function') return planCase;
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
    target: adapter.target, total, judgment_count: total * Object.keys(prepared.recipe.judgments).length,
    ...(images.length && { image_fields: images, ...(adapter.experimentalImages && { experimental_images: true as const }) }),
    required_fields: [...required].sort(), excluded_fields: [...excluded].sort(), context_limit: 'unverified',
    schedule: {
      concurrency: schedule.concurrency, rate_limit: schedule.rateLimit ?? null, timeout_ms: schedule.timeoutMs,
      deadline_ms: schedule.deadlineMs ?? null, stream_order: schedule.onItem ? schedule.order : null, retries,
      ...(maxBatchSize > 1 && { batch_size: maxBatchSize }), ...(schedule.tokenRateLimit && { token_rate_limit: schedule.tokenRateLimit }),
    },
  };
  if (!authorize(summary.required_fields, options.allowFields, config.allowedFields)) {
    return { ...failure('NOT_AUTHORIZED', 'Explicitly allow all required fields for this model.'), plan: summary };
  }
  if (images.length && !authorize(images, options.allowImages)) {
    return { ...failure('NOT_AUTHORIZED', 'Explicitly allow each image field in addition to the field grant.'), plan: summary };
  }
  if (images.length && !adapter.imageFormats?.length) return failure('INCOMPATIBLE_MODEL', 'The provider has not enabled image inputs.');
  const batches: PlannedBatch[] = [];
  let offset = 0;
  for (const input of inputs) {
    const origins = associate(input.items, options);
    if (!Array.isArray(origins)) return origins;
    if (origins.some(({ id }) => id && unsafeId(id, Boolean(record || recordDir)))) {
      return failure('INVALID_ID', 'Use opaque business IDs, not images or local file paths.');
    }
    for (const origin of origins) origin.index += offset;
    const error = planCase(input, origins, batches);
    if (error) return error;
    offset += origins.length;
  }
  if (batchSize !== 1 || options.concurrency === 'auto') {
    summary.schedule.effective_concurrency = workerCount(schedule, batches.length);
  }
  return {
    status: 'success', policy: prepared.policy, recipe: prepared.recipe, connect: adapter.connect,
    batches, summary, mode, retries, schedule,
    ...(record && { record }), ...(recordDir && { recordDir }),
  };
}

export function preview(plan: Plan): PreviewResult {
  if (plan.status === 'failed') return plan;
  return {
    status: 'success', source: 'preview', ...plan.summary,
    requests: plan.batches.flatMap((batch) => batch.requests.map(({ request }) => request)),
  };
}
