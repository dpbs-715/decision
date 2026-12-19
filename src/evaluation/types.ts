import type { Decision } from '../core/types.ts';
import type { EvaluationManifest, PredictionKind } from '../evidence/format.ts';
import type { InputRow, RunOptions, RunStats } from '../runtime/types.ts';

interface Identity {
  id: string;
  input_fingerprint?: string;
}
type Answer = { decision: Decision } | { choice: string } | { labels: readonly string[] };
type Expected = Answer
  | { score: number | readonly [number, number] }
  | { relevant_ids: readonly string[] }
  | { relevance: Readonly<Record<string, number>>; complete?: boolean };
export type Gold = Identity | (Identity & Expected);
export interface EvaluationDataset {
  schema_version: '1';
  split: EvaluationManifest['split'];
  items?: readonly InputRow[];
  cases: readonly {
    id: string;
    name?: string;
    context?: InputRow;
    items?: readonly InputRow[];
    expected?: Expected;
  }[];
}
export type Prediction = Identity & (
  | ({ status?: 'success' } & (Answer | { score: number } | { ranked_ids: readonly string[]; raw_ranked_ids?: readonly string[] }))
  | { status: 'failed' | 'timed_out' | 'cancelled'; error: { code: string } }
);
export interface EvaluationRunOptions extends Omit<RunOptions, 'idField' | 'returnFields' | 'onItem' | 'order'> {
  prediction?: PredictionKind;
}
export interface EvaluateOptions extends EvaluationRunOptions {
  gold?: readonly Gold[];
  scoring?: ScoreOptions;
  baseline?: ScoreReport;
}
export interface PredictionReport {
  kind: 'predictions';
  status: 'success' | 'partial';
  split: EvaluationDataset['split'];
  predictions: Prediction[];
}
export interface EvaluationReport {
  kind: 'evaluation';
  status: 'success' | 'partial';
  score: ScoreReport;
  comparison?: ComparisonReport;
  gate: GateResult;
  execution?: RunStats;
}
export interface MetricDefinition {
  k: readonly number[];
  relevance_threshold: number;
}
export interface Gates {
  minimum?: Readonly<Record<string, number>>;
  min_coverage?: Readonly<Record<string, number>>;
  max_drop?: Readonly<Record<string, number>>;
  max_regressions?: Readonly<Record<string, number>>;
}
export interface ScoreOptions extends Partial<MetricDefinition> { gates?: Gates }
export interface CaseScore {
  id: string;
  status: 'success' | 'missing' | 'failed' | 'timed_out' | 'cancelled';
  error_code?: string;
  kind: 'retrieval' | 'no_match' | 'unlabeled' | 'decision' | 'choice' | 'score' | 'labels';
  empty: boolean;
  input_fingerprint: string | null;
  expected_fingerprint: string | null;
  scores: Record<string, number | null>;
  blocked_by: Record<string, string[]>;
}
export interface Metric {
  value: number | null;
  numerator: number;
  denominator: number;
  eligible: number;
  unknown: number;
  coverage: number | null;
}
export type Metrics = Record<string, Metric>;
export interface GateCheck {
  rule: keyof Gates;
  metric: string;
  threshold: number;
  actual: number | null;
  status: 'passed' | 'failed' | 'inconclusive';
}
export interface GateResult {
  status: GateCheck['status'] | 'not_configured';
  checks: GateCheck[];
}
export interface ScoreReport {
  status: 'success';
  schema_version: '1';
  kind: 'score';
  split: EvaluationDataset['split'] | 'unspecified';
  definition: MetricDefinition;
  total: number;
  unverified: number;
  counts: Record<CaseScore['status'] | 'empty' | 'no_match' | 'unlabeled', number>;
  metrics: Metrics;
  cases: CaseScore[];
  gate: GateResult;
  fingerprint: string;
}
export interface MetricDiff {
  paired: number;
  baseline: number | null;
  current: number | null;
  delta: number | null;
  improved: string[];
  regressed: string[];
  unchanged: string[];
  excluded: { id: string; reason: string }[];
}
export interface ComparisonReport {
  status: 'success';
  schema_version: '1';
  kind: 'comparison';
  baseline: Metrics;
  current: Metrics;
  added: string[];
  removed: string[];
  metrics: Record<string, MetricDiff>;
  gate: GateResult;
}
