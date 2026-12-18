import { failure, type Failure } from './result.ts';
import type { Comparison, Condition, Decision, Lookup, Scale, Source, Threshold } from './types.ts';

export type Predicate = (get: Lookup) => Decision | null;
const probability = { min: 0, max: 1 };

export function scaleOf(source: Exclude<Source, { type: 'choice' }>): Scale {
  if (source.type === 'score') return source.scale;
  if (source.type === 'probability') return probability;
  return { min: -Infinity, max: Infinity };
}

function matches(test: Comparison, value: string | number): boolean {
  if ('eq' in test) return value === test.eq;
  if ('ne' in test) return value !== test.ne;
  if (typeof value !== 'number') return false;
  if ('gte' in test) return value >= test.gte;
  if ('gt' in test) return value > test.gt;
  if ('lte' in test) return value <= test.lte;
  if ('lt' in test) return value < test.lt;
  return value >= test.between[0] && value <= test.between[1];
}

function bounds(test: Comparison, domain: Scale): Scale | undefined {
  const within = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
    && value >= domain.min && value <= domain.max;
  if ('between' in test) {
    const [min, max] = test.between;
    return within(min) && within(max) && min <= max ? { min, max } : undefined;
  }
  const value = Object.values(test)[0];
  if (!within(value)) return;
  if ('eq' in test) return { min: value, max: value };
  if ('ne' in test) return domain;
  if ('lt' in test || 'lte' in test) return { min: domain.min, max: value };
  return { min: value, max: domain.max };
}

function validateThreshold(source: Source, { accept, reject }: Threshold): Failure | undefined {
  let overlap = false;
  if (source.type === 'choice') {
    for (const test of reject ? [accept, reject] : [accept]) {
      const option = 'eq' in test ? test.eq : 'ne' in test ? test.ne : undefined;
      if (typeof option !== 'string' || !source.options.includes(option)) {
        return failure('INVALID_COMPARISON', 'Choice comparisons require eq or ne with a declared option.');
      }
    }
    if (reject) overlap = source.options.some((option) => matches(accept, option) && matches(reject, option));
  } else {
    const domain = scaleOf(source);
    const yes = bounds(accept, domain);
    const no = reject && bounds(reject, domain);
    if (!yes || (reject && !no)) return failure('INVALID_THRESHOLDS', 'Thresholds must be within the field scale.');
    if (reject && no) {
      // A shared endpoint overlaps only if both comparisons include it, including eq/ne.
      const min = Math.max(yes.min, no.min);
      const max = Math.min(yes.max, no.max);
      overlap = min < max || (min === max && matches(accept, min) && matches(reject, min));
    }
  }
  if (overlap) return failure('INVALID_THRESHOLDS', 'Acceptance and rejection conditions overlap.');
}

export function compileCondition(condition: Condition, fields: ReadonlyMap<string, Source>): Predicate | Failure {
  // The schema guarantees one key. Use the operand shape so field names are not reserved.
  const [key, body] = Object.entries<Threshold | Condition | readonly Condition[]>(condition)[0]!;
  if (Array.isArray(body)) {
    const parts: Predicate[] = [];
    for (const child of body) {
      const part = compileCondition(child, fields);
      if (typeof part !== 'function') return part;
      parts.push(part);
    }
    const decisive = key === 'all' ? 'rejected' : 'accepted';
    return (get) => {
      const results = parts.map((part) => part(get));
      if (results.includes(null)) return null;
      if (results.includes(decisive)) return decisive;
      if (results.includes('uncertain')) return 'uncertain';
      return key === 'all' ? 'accepted' : 'rejected';
    };
  }
  if (!('accept' in body) || 'accept' in body.accept) {
    const inner = compileCondition(body as Condition, fields);
    if (typeof inner !== 'function') return inner;
    return (get) => {
      const result = inner(get);
      if (result === 'accepted') return 'rejected';
      if (result === 'rejected') return 'accepted';
      return result;
    };
  }
  const source = fields.get(key);
  if (!source) return failure('UNKNOWN_JUDGMENT', `Unknown field "${key}".`);
  const threshold = body as Threshold;
  const error = validateThreshold(source, threshold);
  if (error) return error;
  return (get) => {
    const value = get(key);
    if (value === null) return null;
    if (matches(threshold.accept, value)) return 'accepted';
    if (!threshold.reject || matches(threshold.reject, value)) return 'rejected';
    return 'uncertain';
  };
}
