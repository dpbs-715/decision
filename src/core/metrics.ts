import { compileCondition, scaleOf } from './conditions.ts';
import { failure, type Failure } from './result.ts';
import type { Judgment, Lookup, Metric, MetricResult, Scale } from './types.ts';

interface Contribution {
  key: string | number;
  weight: number;
  read: (get: Lookup) => number | null;
}

type Calculate = (get: Lookup) => MetricResult;

function contributions(metric: Metric, fields: ReadonlyMap<string, Judgment>): Contribution[] | Failure {
  const parts: Contribution[] = [];
  if ('conditions' in metric) {
    for (const [key, condition] of metric.conditions.entries()) {
      const check = compileCondition(condition, fields);
      if (typeof check !== 'function') return check;
      parts.push({ key, weight: 1, read(get) {
        const result = check(get);
        if (result === null || result === 'uncertain') return null;
        return result === 'accepted' ? 1 : 0;
      } });
    }
    return parts;
  }

  let scale: Scale | undefined;
  for (const input of metric.inputs) {
    const { field, normalize } = input;
    const source = fields.get(field);
    if (!source) return failure('UNKNOWN_JUDGMENT', `Metrics require a raw judgment, not "${field}".`);
    if (source.type === 'choice') return failure('INVALID_METRIC', 'Choice values require conditional aggregation.');
    if (('weight' in input) !== (metric.op === 'weighted_average')) {
      return failure('INVALID_WEIGHTS', 'Only weighted averages require a weight on every input.');
    }
    const { min, max } = scaleOf(source);
    if (normalize === 'divide_by_max' && (min < 0 || max <= 0)) {
      return failure('INVALID_SCALE', 'divide_by_max requires a nonnegative scale with a positive maximum.');
    }
    const effective = normalize ? { min: 0, max: 1 } : { min, max };
    if (scale && (scale.min !== effective.min || scale.max !== effective.max)) {
      return failure('INCOMPATIBLE_SCALES', 'Normalize incompatible scales before aggregation.');
    }
    scale = effective;
    const weight = 'weight' in input ? input.weight : 1;
    if (weight === 0) continue;
    parts.push({ key: field, weight, read(get) {
      const value = get(field);
      if (typeof value !== 'number') return null;
      if (normalize === 'min_max') return (value - min) / (max - min);
      if (normalize === 'divide_by_max') return value / max;
      return value;
    } });
  }
  return parts;
}

// Use integer units when decimal weights round-trip exactly (e.g. 0.7 + 0.1 = 8 tenths).
// Never round a policy threshold or erase a genuinely smaller contribution.
function weightUnits(parts: Contribution[]) {
  for (let factor = 1; factor <= Number.MAX_SAFE_INTEGER; factor *= 10) {
    const units = parts.map(({ weight }) => Math.round(weight * factor));
    if (!Number.isSafeInteger(sum(units))) break;
    if (units.every((unit, i) => unit / factor === parts[i]!.weight)) return { units, factor };
  }
  return { units: parts.map(({ weight }) => weight), factor: 1 };
}

function sum(values: readonly number[]) {
  let total = 0;
  let correction = 0;
  for (const value of values) {
    const adjusted = value - correction;
    const next = total + adjusted;
    correction = (next - total) - adjusted;
    total = next;
  }
  return total;
}

function aggregate(op: Metric['op'], values: number[], weights: number[], denominator: number) {
  switch (op) {
    case 'min': return values.reduce((a, b) => Math.min(a, b));
    case 'max': return values.reduce((a, b) => Math.max(a, b));
    case 'count':
    case 'sum': return sum(values);
    case 'ratio': return sum(values) / denominator;
    case 'average':
    case 'weighted_average': {
      const origin = values[0]!;
      return origin + sum(values.map((value, i) => (value - origin) * weights[i]!)) / denominator;
    }
  }
}

export function compileMetric(metric: Metric, fields: ReadonlyMap<string, Judgment>): Calculate | Failure {
  const parts = contributions(metric, fields);
  if (!Array.isArray(parts)) return parts;
  const { units, factor } = weightUnits(parts);
  const total = sum(units);
  if (!Number.isFinite(total) || total <= 0) return failure('INVALID_WEIGHTS', 'Total weight must be positive and finite.');
  return (get) => {
    const values: number[] = [];
    const weights: number[] = [];
    const missing: (string | number)[] = [];
    for (const [index, { key, read }] of parts.entries()) {
      const value = read(get);
      if (value === null) missing.push(key);
      else {
        values.push(value);
        weights.push(units[index]!);
      }
    }
    const denominator = sum(weights);
    const coverage = denominator / total;
    const details = { coverage, denominator: denominator / factor, missing };
    if (denominator === 0 || (missing.length && (!metric.missing || coverage < metric.missing.min_coverage))) {
      return { status: 'unavailable', ...details };
    }
    const value = aggregate(metric.op, values, weights, denominator);
    return { status: 'available', value, ...details };
  };
}
