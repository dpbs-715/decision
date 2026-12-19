import type { Failure } from './result.ts';

export type Scale = { min: number; max: number };
export type Judgment =
  | { type: 'probability'; criteria?: { true: string; false: string } }
  | { type: 'choice'; options: readonly string[] }
  | { type: 'score'; scale: Scale; levels?: readonly string[] };
export type Source = Judgment | { type: 'metric' };
export type Value = number | string | null;
export type Lookup = (field: string) => Value;

export interface SimulationItem {
  readonly id?: string;
  readonly judgments: Readonly<Record<string, Value>>;
}

export const decisions = ['accepted', 'uncertain', 'rejected'] as const;
export type Decision = (typeof decisions)[number];
export type Comparison =
  | { eq: number | string } | { ne: number | string }
  | { lt: number } | { lte: number } | { gt: number } | { gte: number }
  | { between: readonly [number, number] };
export type Threshold = { accept: Comparison; reject?: Comparison };
export type Condition =
  | Record<string, Threshold>
  | { all: readonly Condition[] } | { any: readonly Condition[] } | { not: Condition };

type MetricInput = { field: string; normalize?: 'min_max' | 'divide_by_max' };
export type Metric = { missing?: { policy: 'ignore'; min_coverage: number } } & (
  | { op: 'sum' | 'average' | 'min' | 'max'; inputs: readonly MetricInput[] }
  | { op: 'weighted_average'; inputs: readonly (MetricInput & { weight: number })[] }
  | { op: 'count' | 'ratio'; conditions: readonly Condition[] }
);
export type MetricResult = {
  coverage: number;
  denominator: number;
  missing: (string | number)[];
} & ({ status: 'available'; value: number } | { status: 'unavailable'; value?: never });

type Rule = { label: string; when: Condition };
export type DecisionPolicy =
  | { mode: 'boolean'; when: Condition }
  | { mode: 'single'; rules: readonly (Rule & { priority?: number })[]; default?: string }
  | { mode: 'multiple'; rules: readonly Rule[] };
export type SingleDecision =
  | { status: 'matched'; label: string }
  | { status: 'uncertain' | 'conflict' | 'no_match' };
export type MultipleDecision = { labels: Record<string, Decision> };
export type Verdict = Decision | SingleDecision | MultipleDecision;

export interface SortKey {
  readonly field: string;
  readonly order: 'asc' | 'desc';
}
export type Limits = Readonly<Record<string, number | Readonly<Record<string, number>>>>;
export interface Policy {
  judgments: Readonly<Record<string, Judgment>>;
  metrics?: Readonly<Record<string, Metric>>;
  decision?: DecisionPolicy;
  output?: { sort?: readonly SortKey[]; limits?: Limits };
}

export interface Origin {
  index: number;
  fields?: Readonly<Record<string, Value | boolean>>;
}

export interface ResultRow extends SimulationItem, Origin {
  rank?: number;
  metrics?: Record<string, MetricResult>;
  decision?: Verdict;
  rule_hits?: number[];
}
export type CustomDecision = (row: Readonly<Pick<ResultRow, 'index' | 'id' | 'judgments' | 'metrics'>>) => Decision;
export type Groups = Record<Decision, ResultRow[]>;
export type Output =
  | { items: ResultRow[] }
  | { groups: Groups }
  | { single: { matched: Record<string, ResultRow[]>; no_match: ResultRow[]; conflict: ResultRow[]; uncertain: ResultRow[] } }
  | { multiple: Record<string, Groups> };

export interface PreparedPolicy {
  status: 'success';
  compute(row: ResultRow): Failure | undefined;
  project(rows: ResultRow[]): Output;
  evaluate(items: readonly SimulationItem[]): Failure | {
    status: 'success';
    all: readonly ResultRow[];
    output: Output;
    completeness: 'complete' | 'incomplete';
  };
}
