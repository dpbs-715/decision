import { preparePolicy } from './engine.ts';
import type { Failure } from './result.ts';
import type { Decision, Policy, SortKey } from './types.ts';

export interface ProbabilityItem {
  readonly id?: string;
  readonly judgments: Readonly<Record<string, number>>;
}

interface ThresholdRule {
  readonly field: string;
  readonly acceptAtLeast: number;
  readonly rejectAtMost?: number;
}

export type ProbabilityPolicy = { readonly sort?: readonly SortKey[] } & (
  | { readonly rule?: never; readonly limits?: never }
  | { readonly rule: ThresholdRule; readonly limits?: Partial<Record<Decision, number>> }
);

type Row = ProbabilityItem & { index: number; rank?: number };
type ProbabilityOutput = { items: Row[] } | { groups: Record<Decision, (Row & { decision: Decision })[]> };
export type ProbabilityResult = Failure | ({ status: 'success' } & ProbabilityOutput);

// The standalone demo supplies probabilities directly, without a Recipe or a schema loader.
export function evaluateProbabilities(
  items: readonly ProbabilityItem[], policy: ProbabilityPolicy = {},
): ProbabilityResult {
  const { rule, sort = [], limits } = policy;
  const fields = new Set(items.flatMap((item) => Object.keys(item.judgments)));
  for (const key of sort) fields.add(key.field);
  if (rule) fields.add(rule.field);
  const definition: Policy = {
    judgments: Object.fromEntries([...fields].map((key) => [key, { type: 'probability' as const }])),
    output: { sort, ...(limits && { limits }) },
  };
  if (rule) {
    definition.decision = {
      mode: 'boolean',
      when: { [rule.field]: {
        accept: { gte: rule.acceptAtLeast },
        ...(rule.rejectAtMost === undefined ? {} : { reject: { lte: rule.rejectAtMost } }),
      } },
    };
  }
  const prepared = preparePolicy(definition);
  if (prepared.status === 'failed') return prepared;
  const result = prepared.evaluate(items);
  if (result.status === 'failed') return result;
  return { status: 'success', ...result.output as ProbabilityOutput };
}
