import { compileDecision } from './decisions.ts';
import { compileMetric } from './metrics.ts';
import { compileOutput } from './output.ts';
import { failure, type Failure } from './result.ts';
import { decisions, type CustomDecision, type Judgment, type Lookup, type MetricResult, type Policy, type PreparedPolicy, type ResultRow, type Source } from './types.ts';

export function validateId(id: unknown, index: number, ids: Set<string>): Failure | undefined {
  if (typeof id !== 'string' || !id.trim()) return failure('INVALID_ID', `Item ${index} requires a nonblank string ID.`);
  if (ids.has(id)) return failure('DUPLICATE_ID', `Item ${index} repeats an ID.`);
  ids.add(id);
}

export function validJudgment(field: Judgment, value: unknown): value is string | number {
  if (field.type === 'choice') return typeof value === 'string' && field.options.includes(value);
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  if (field.type === 'score') return value >= field.scale.min && value <= field.scale.max;
  return value >= 0 && value <= 1;
}

function validateRow(row: ResultRow, fields: ReadonlyMap<string, Judgment>, ids: Set<string>): Failure | undefined {
  const { id, index, judgments } = row;
  if (id !== undefined) {
    const error = validateId(id, index, ids);
    if (error) return error;
  }
  if (Object.keys(judgments).some((key) => !fields.has(key))) {
    return failure('UNKNOWN_JUDGMENT', `Item ${index} includes an undeclared judgment.`);
  }
  if (!fields.size) return failure('MISSING_JUDGMENT', `Item ${index} has no judgments.`);
  for (const [key, field] of fields) {
    if (!Object.hasOwn(judgments, key)) {
      return failure('MISSING_JUDGMENT', `Item ${index} is missing the required judgment "${key}".`);
    }
    const value = judgments[key];
    if (value === null || validJudgment(field, value)) continue;
    if (field.type === 'choice') return failure('INVALID_CHOICE', `Item ${index} needs a declared option for "${key}".`);
    if (field.type === 'score') return failure('INVALID_SCORE', `Item ${index} needs a score on the scale of "${key}".`);
    return failure('INVALID_PROBABILITY', `Item ${index} needs a probability between 0 and 1 for "${key}".`);
  }
}

export function preparePolicy(policy: Policy, custom?: CustomDecision): PreparedPolicy | Failure {
  if (custom !== undefined && (typeof custom !== 'function' || policy.decision)) {
    return failure('INVALID_ARGUMENTS', 'Supply a host decision function or a declarative policy, never both.');
  }
  const raw = new Map(Object.entries(policy.judgments));
  for (const [name, field] of raw) {
    if (field.type === 'score') {
      const { min, max } = field.scale;
      if (min >= max || !Number.isFinite(max - min)) {
        return failure('INVALID_SCALE', `Score "${name}" requires a finite increasing scale.`);
      }
    }
  }
  const fields = new Map<string, Source>(raw);
  const metrics = new Map<string, (get: Lookup) => MetricResult>();
  for (const [name, definition] of Object.entries(policy.metrics ?? {})) {
    if (raw.has(name)) return failure('DUPLICATE_FIELD', `Metric "${name}" shadows a judgment.`);
    const calculate = compileMetric(definition, raw);
    if (typeof calculate !== 'function') return calculate;
    metrics.set(name, calculate);
    fields.set(name, { type: 'metric' });
  }
  const decide = policy.decision && compileDecision(policy.decision, fields);
  if (decide && typeof decide !== 'function') return decide;
  const project = compileOutput(policy, fields, custom !== undefined);
  if (typeof project !== 'function') return project;

  function compute(row: ResultRow): Failure | undefined {
    const values = new Map(Object.entries(row.judgments));
    const get: Lookup = (field) => values.get(field) ?? null;
    const computed = new Map<string, MetricResult>();
    for (const [name, calculate] of metrics) {
      const metric = calculate(get);
      if (metric.status === 'available' && !Number.isFinite(metric.value)) {
        return failure('INVALID_METRIC', `Metric "${name}" is not finite for item ${row.index}.`);
      }
      computed.set(name, metric);
      values.set(name, metric.value ?? null);
    }
    if (computed.size) row.metrics = Object.fromEntries(computed);
    if (custom) {
      const decision = custom(structuredClone(row));
      if (!decisions.includes(decision)) return failure('INVALID_DECISION', 'Expected a synchronous three-state decision.');
      row.decision = decision;
    } else if (typeof decide === 'function') {
      const outcome = decide(get);
      if (!outcome) return failure('UNAVAILABLE_VALUE', `Item ${row.index} lacks a value needed for a decision.`);
      row.decision = outcome.decision;
      if (outcome.rule_hits) row.rule_hits = outcome.rule_hits;
    }
  }

  return {
    status: 'success',
    compute(row) {
      return validateRow(row, raw, new Set()) ?? compute(row);
    },
    project,
    evaluate(items) {
      const ids = new Set<string>();
      const all: ResultRow[] = [];
      let complete = true;
      for (const [index, { id, judgments }] of items.entries()) {
        const row: ResultRow = { index, ...(id === undefined ? {} : { id }), judgments: { ...judgments } };
        const error = validateRow(row, raw, ids);
        if (error) return error;
        if (Object.values(row.judgments).includes(null)) complete = false;
        all.push(row);
      }
      // Validate the full snapshot before computation. Limits only change the final projection.
      for (const row of all) {
        const error = compute(row);
        if (error) return error;
      }
      return { status: 'success', all, output: project(all), completeness: complete ? 'complete' : 'incomplete' };
    },
  };
}
