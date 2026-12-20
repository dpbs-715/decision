import { failure, type Failure } from '../core/result.ts';
import type { Threshold } from '../core/types.ts';
import { declarative, type Recipe } from '../recipes/recipe.ts';
import { isRow, uniqueFields } from '../security/fields.ts';
import { planRun, type Plan } from './plan.ts';
import { relevance } from './rank.ts';
import type { ClientConfig, RunOptions, ThresholdOptions } from './types.ts';

export const shortcuts = ['check', 'choose', 'score', 'classify', 'rank'] as const;
export type Shortcut = (typeof shortcuts)[number];
export type Questions = Pick<Recipe, 'input' | 'judgments'>;

const common: readonly (keyof RunOptions)[] = [
  'allowFields', 'allowImages', 'allowImageFiles', 'idField', 'returnFields', 'mode', 'retries', 'record', 'recordDir',
  'concurrency', 'rateLimit', 'tokenRateLimit', 'batchSize', 'timeoutMs', 'deadlineMs', 'signal', 'onItem', 'order',
];
const selection = ['fields', 'imageFields'] as const;
const numeric = ['threshold', 'accept', 'reject'] as const;
const extra: Record<Shortcut | 'ask', readonly (keyof QuestionOptions)[]> = {
  ask: [],
  check: [...selection, 'criteria', ...numeric],
  choose: [...selection, 'options', 'exists'],
  score: [...selection, 'levels', ...numeric],
  classify: [...selection, 'labels', ...numeric],
  rank: [...selection, ...numeric],
};

function checkOptions(command: Shortcut | 'ask', options: QuestionOptions) {
  const allowed = new Set<string>([...common, ...extra[command]]);
  if (!isRow(options) || Object.keys(options).some((key) => !allowed.has(key))) {
    return failure('INVALID_ARGUMENTS', `Unexpected options for ${command}.`);
  }
}

export function planAsk(config: ClientConfig, spec: unknown, input: unknown, options: RunOptions): Plan {
  const error = checkOptions('ask', options);
  if (error) return error;
  const definition = askDefinition(spec);
  return 'error' in definition ? definition : planRun(config, definition, input, options);
}

// A question file is data, never a source of model settings, permissions, or input samples.
export function askDefinition(spec: unknown) {
  if (!declarative(spec) || !isRow(spec) || Object.keys(spec).some((key) => key !== 'input' && key !== 'judgments')) {
    return failure('INVALID_ARGUMENTS', 'A question file may contain only input and judgments.');
  }
  return { schema_version: '1', name: 'ask', version: '1', ...(spec.input !== undefined && { input: spec.input }), judgments: spec.judgments };
}

function cutoffs({ threshold, accept, reject }: ThresholdOptions): Threshold | Failure | undefined {
  if (threshold !== undefined) {
    if (accept !== undefined || reject !== undefined) {
      return failure('INVALID_ARGUMENTS', 'Use either threshold or the accept/reject pair.');
    }
    return { accept: { gte: threshold } };
  }
  if (accept === undefined && reject === undefined) return;
  if (accept === undefined || reject === undefined) return failure('INVALID_ARGUMENTS', 'Supply both accept and reject.');
  return { accept: { gte: accept }, reject: { lte: reject } };
}

function shortcutItems(input: unknown, options: ThresholdOptions) {
  const values = Array.isArray(input) ? input : [input];
  if (!values.length) return failure('INVALID_INPUT', 'Provide at least one item.');
  const directImage = (value: unknown) => isRow(value) && value.type === 'image' && 'source' in value;
  const text = values.every((value) => typeof value === 'string');
  if (text || values.every(directImage)) {
    if (options.fields !== undefined || options.imageFields !== undefined || options.idField !== undefined || options.returnFields?.length) {
      return failure('INVALID_ARGUMENTS', 'Field selection and IDs require structured items.');
    }
    return text ? { items: values.map((text) => ({ text })), fields: ['text'] }
      : { items: values.map((image) => ({ image })), imageFields: ['image'] };
  }
  if (!values.every(isRow) || values.some(directImage)) return failure('INVALID_INPUT', 'Use only strings, only images or only structured items.');
  return { items: values, fields: options.fields ?? [], imageFields: options.imageFields ?? [] };
}

function labelQuestions(labels: unknown): [string, string][] | undefined {
  if (Array.isArray(labels)) {
    if (!labels.length || !uniqueFields(labels)) return;
    return labels.map((label) => [label, `Does the item relate to the topic "${label}"?`]);
  }
  if (!isRow(labels)) return;
  const entries = Object.entries(labels);
  if (entries.length && uniqueFields(Object.keys(labels)) &&
      entries.every((entry): entry is [string, string] => typeof entry[1] === 'string')) return entries;
}

// CLI flags, criteria documents and SDK options all describe the same question types.
export interface QuestionOptions extends ThresholdOptions {
  criteria?: unknown;
  options?: unknown;
  exists?: unknown;
  levels?: unknown;
  labels?: unknown;
}

export function planShortcut(
  config: ClientConfig, command: Shortcut, subject: string, input: unknown, options: QuestionOptions = {},
): Plan {
  if (!isRow(options)) return failure('INVALID_ARGUMENTS', 'Expected shortcut options.');
  if (command === 'rank' && (typeof subject !== 'string' || !subject.trim())) {
    return failure('INVALID_ARGUMENTS', 'A nonempty query is required.');
  }
  const selected = shortcutItems(input, options);
  if ('error' in selected) return selected;
  const { items, ...selection } = selected;
  const definition = shortcutDefinition(command, subject, { ...options, ...selection });
  if ('error' in definition) return definition;
  return planRun(config, definition, { items, ...(command === 'rank' && { context: { query: subject } }) }, options);
}

export function shortcutDefinition(command: Shortcut, subject: string, options: QuestionOptions): Recipe | Failure {
  const error = checkOptions(command, options);
  if (error) return error;
  if (command !== 'classify' && command !== 'rank' && (typeof subject !== 'string' || !subject.trim())) {
    return failure('INVALID_ARGUMENTS', 'A nonempty question is required.');
  }
  const { fields: text = options.imageFields ? [] : ['text'], imageFields = [] } = options;
  if (!uniqueFields(text) || !uniqueFields(imageFields)) return failure('INVALID_FIELD', 'Use arrays of valid field names.');
  const fields = [...text, ...imageFields];
  if (!fields.length || !uniqueFields(fields)) return failure('INVALID_FIELD', 'Select distinct fields for structured items.');
  const ranking = command === 'rank';
  if (ranking && fields.includes('query')) return failure('INVALID_FIELD', 'The name query is reserved for the search query.');
  const cutoff = cutoffs(options);
  if (cutoff && 'error' in cutoff) return cutoff;
  const state = Object.fromEntries(fields.map((field) => [field, `item.${field}`]));
  const definition: Recipe = {
    schema_version: '1', name: command, version: '1',
    input: {
      item: Object.fromEntries(fields.map((field) => [field, imageFields.includes(field) ? 'image' : 'string'])),
      ...(ranking && { context: { query: 'string' as const } }),
    },
    judgments: {},
  };
  switch (command) {
    case 'rank':
      definition.judgments = { relevance: { ...relevance, state: { query: 'context.query', ...state } } };
      definition.output = { sort: [{ field: 'relevance', order: 'desc' }] };
      break;
    case 'check': {
      const { criteria } = options;
      definition.judgments.probability = { type: 'probability', question: subject, state };
      if (criteria !== undefined) {
        if (!isRow(criteria) || typeof criteria.true !== 'string' || typeof criteria.false !== 'string' ||
            Object.keys(criteria).length !== 2) {
          return failure('INVALID_ARGUMENTS', 'Provide true and false criteria together.');
        }
        definition.judgments.probability.criteria = { true: criteria.true, false: criteria.false };
      }
      break;
    }
    case 'choose': {
      if (!Array.isArray(options.options) || (options.exists !== undefined && typeof options.exists !== 'string')) {
        return failure('INVALID_ARGUMENTS', 'Choose requires named options and does not apply numeric thresholds.');
      }
      definition.judgments.choice = { type: 'choice', question: subject, options: options.options, state };
      if (options.exists !== undefined) {
        definition.judgments.exists = { type: 'probability', question: options.exists, state };
      }
      break;
    }
    case 'score': {
      const { levels } = options;
      if (!Array.isArray(levels) || levels.length < 2) return failure('INVALID_ARGUMENTS', 'Describe at least two ordered levels.');
      definition.judgments.score = { type: 'score', question: subject, levels, scale: { min: 0, max: levels.length - 1 }, state };
      break;
    }
    case 'classify': {
      const labels = labelQuestions(options.labels);
      if (!labels) {
        return failure('INVALID_ARGUMENTS', 'Specify unique label names or a map of labels to questions.');
      }
      definition.judgments = Object.fromEntries(labels.map(([name, question]) =>
        [name, { type: 'probability' as const, question, state }]));
      if (cutoff) definition.decision = {
        mode: 'multiple', rules: labels.map(([label]) => ({ label, when: { [label]: cutoff } })),
      };
      break;
    }
  }
  if (cutoff && command !== 'classify') {
    const field = Object.keys(definition.judgments)[0]!;
    definition.decision = { mode: 'boolean', when: { [field]: cutoff } };
  }
  return definition;
}
