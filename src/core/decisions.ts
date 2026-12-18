import { compileCondition, type Predicate } from './conditions.ts';
import { failure, type Failure } from './result.ts';
import type { Decision, DecisionPolicy, Lookup, SingleDecision, Source, Verdict } from './types.ts';

type Decide = (get: Lookup) => { decision: Verdict; rule_hits?: number[] } | null;
interface RuleResult {
  label: string;
  priority: number;
  result: Decision;
}

function select(results: RuleResult[], fallback?: string): SingleDecision {
  const hits = results.filter(({ result }) => result === 'accepted');
  const highest = hits.reduce((best, rule) => Math.max(best, rule.priority), -Infinity);
  const leaders = new Set(hits.filter((rule) => rule.priority === highest).map((rule) => rule.label));
  const possible = results.filter((rule) => rule.result === 'uncertain' && rule.priority >= highest);

  // Another tie cannot undo an existing conflict. Only a higher priority can.
  if (leaders.size > 1) {
    return { status: possible.some((rule) => rule.priority > highest) ? 'uncertain' : 'conflict' };
  }
  const winner = leaders.values().next().value ?? fallback;
  if (possible.some((rule) => rule.label !== winner)) return { status: 'uncertain' };
  return winner === undefined ? { status: 'no_match' } : { status: 'matched', label: winner };
}

export function compileDecision(policy: DecisionPolicy, fields: ReadonlyMap<string, Source>): Decide | Failure {
  if (policy.mode === 'boolean') {
    const check = compileCondition(policy.when, fields);
    if (typeof check !== 'function') return check;
    return (get) => {
      const decision = check(get);
      return decision === null ? null : { decision };
    };
  }

  const labels = new Set<string>();
  const rules: { label: string; priority: number; check: Predicate }[] = [];
  for (const rule of policy.rules) {
    if (policy.mode === 'multiple') {
      if ('priority' in rule) return failure('INVALID_RECIPE', 'Multiple labels do not use priorities.');
      if (labels.has(rule.label)) return failure('DUPLICATE_LABEL', 'Multiple labels must be unique.');
    }
    labels.add(rule.label);
    const check = compileCondition(rule.when, fields);
    if (typeof check !== 'function') return check;
    rules.push({ label: rule.label, priority: 'priority' in rule ? rule.priority : 0, check });
  }
  return (get) => {
    const results: RuleResult[] = [];
    const rule_hits: number[] = [];
    for (const [index, rule] of rules.entries()) {
      const result = rule.check(get);
      if (result === null) return null;
      if (result === 'accepted') rule_hits.push(index);
      results.push({ label: rule.label, priority: rule.priority, result });
    }
    const decision = policy.mode === 'single'
      ? select(results, policy.default)
      : { labels: Object.fromEntries(results.map(({ label, result }) => [label, result])) };
    return { decision, rule_hits };
  };
}
