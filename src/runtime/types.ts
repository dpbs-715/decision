import type { Output, ResultRow, SimulationItem } from '../core/types.ts';
import type { Failure } from '../core/result.ts';
import type { Adapter, PreparedRequest, Provider, ProviderUsage } from '../providers/contract.ts';
import type { ImagePreview } from '../security/images.ts';

export type Transport = (url: string, init?: RequestInit) => Promise<Response>;

export type ClientConfig = { model: string; allowedFields?: readonly string[] } & (
  | { provider?: never; apiKey?: string | (() => string | undefined | Failure); fetch?: Transport }
  | { provider: Provider; apiKey?: never; fetch?: never }
);

export type InputRow = Readonly<Record<string, unknown>>;
export interface RunInput {
  context?: InputRow;
  items: readonly InputRow[];
}
export type StreamItem = { type: 'item' } & (
  | ({ status: 'success' } & ResultRow)
  | ({ status: 'failed' } & ItemFailure)
);
export interface SchedulingOptions {
  /** Max concurrent items or batches. 'auto' selects 4, 8 or 16; omitted means 1. */
  concurrency?: number | 'auto';
  rateLimit?: number;
  tokenRateLimit?: number;
  timeoutMs?: number;
  deadlineMs?: number;
  signal?: AbortSignal;
  onItem?: (item: StreamItem) => void | Promise<void>;
  order?: 'input' | 'completion';
}
export interface RunOptions extends SchedulingOptions {
  /** Jev candidate limit per request. 'auto' selects 30, 50 or 100; omitted means per-item. */
  batchSize?: number | 'auto';
  idField?: string;
  returnFields?: readonly string[];
  allowFields?: readonly string[];
  allowImages?: readonly string[];
  allowImageFiles?: readonly string[];
  mode?: 'strict' | 'best-effort';
  retries?: number;
  record?: string;
  recordDir?: string;
}
export type TextInput = string | readonly string[] | InputRow | readonly InputRow[];
export interface TextOptions extends RunOptions {
  fields?: readonly string[];
  imageFields?: readonly string[];
}
export interface ThresholdOptions extends TextOptions {
  threshold?: number;
  accept?: number;
  reject?: number;
}
export interface CheckOptions extends ThresholdOptions {
  criteria?: { true: string; false: string };
}
export interface ChooseOptions extends TextOptions {
  options: readonly string[];
  exists?: string;
}
export interface ScoreOptions extends ThresholdOptions {
  levels: readonly string[];
}
export interface ClassifyOptions extends ThresholdOptions {
  labels: readonly string[] | Readonly<Record<string, string>>;
}
export type RankOptions = ThresholdOptions;

export interface PreviewRequest {
  index: number;
  indices?: number[];
  estimated_tokens?: number;
  fields: string[];
  body: Omit<PreparedRequest['body'], 'state'> & { state: Record<string, string | number | boolean | ImagePreview> };
}
export interface PlanSummary {
  target: Adapter['target'];
  total: number;
  judgment_count: number;
  required_fields: string[];
  image_fields?: string[];
  experimental_images?: true;
  excluded_fields: string[];
  context_limit: 'unverified';
  schedule: {
    concurrency: number;
    effective_concurrency?: number;
    rate_limit: number | null;
    batch_size?: number;
    token_rate_limit?: number;
    timeout_ms: number;
    deadline_ms: number | null;
    stream_order: 'completion' | 'input' | null;
    retries: number;
  };
}
export type PreviewResult = (Failure & { plan?: PlanSummary }) | (PlanSummary & {
  status: 'success'; source: 'preview'; requests: PreviewRequest[];
});

type Distributions = Record<string, { confidence?: number; probabilities?: Record<string, number> }>;
export interface RequestStats {
  index: number;
  indices?: number[];
  attempts: number;
  model?: string | null;
  usage?: ProviderUsage;
  distributions?: Distributions;
  item_distributions?: Record<number, Distributions>;
}
export interface ItemFailure {
  index: number;
  id?: string;
  code: string;
}
export interface RunStats {
  source: 'model';
  provider: string;
  model: string;
  total: number;
  succeeded: number;
  judgment_count: number;
  record?: string;
  failures: ItemFailure[];
  requests: RequestStats[];
  not_started: number;
  cancelled: number;
}
export type Interrupted = {
  status: 'cancelled' | 'timed_out';
  error: Failure['error'];
  execution: RunStats;
  completed: (SimulationItem & { index: number })[];
};
export type RunResult = Interrupted | (Failure & {
  plan?: PlanSummary;
  execution?: RunStats;
  completed?: Interrupted['completed'];
}) | (RunStats & Output & (
  | { status: 'success'; completeness: 'complete' }
  | { status: 'partial'; completeness: 'incomplete' }
));
