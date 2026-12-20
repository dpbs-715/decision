import type { Failure } from '../core/result.ts';
import type { Judgment } from '../core/types.ts';
import type { ImageFormat, ProviderImage } from '../security/images.ts';

export type ProviderQuestion = { question: string } & (
  | Extract<Judgment, { type: 'probability' }>
  | (Exclude<Judgment, { type: 'probability' }> & { criteria?: never })
);
export interface ProviderRequest {
  model: string;
  state: Record<string, string | number | boolean | ProviderImage>;
  questions: Record<string, ProviderQuestion>;
}

// Keep the TypeSafe preview wire format distinct from a host provider's business-scale questions.
export type ScalarFields = Record<string, string | number | boolean>;
type Instructions = string | { question: string; candidate: ScalarFields };
export type JevQuestion =
  | { type: 'noul'; instructions: Instructions; criteria?: { true: string; false: string } }
  | { type: 'choice'; instructions: Instructions; criteria: Record<string, null> }
  | { type: 'score'; instructions: Instructions; criteria: readonly [string, string, ...string[]] };
export interface RequestBody {
  model: string;
  state: ProviderRequest['state'];
  questions: Record<string, JevQuestion>;
}
export interface ProviderAnswer {
  value: number | string;
  confidence?: number;
  probabilities?: Record<string, number>;
}
export interface ProviderUsage {
  input_tokens: number | null;
  output_tokens: number | null;
}
export type ProviderResult =
  | { status: 'success'; answers: Record<string, ProviderAnswer>; model?: string; usage?: ProviderUsage }
  | { status: 'failed'; code: 'TEMPORARY_FAILURE'; retryAfterMs?: number }
  | { status: 'failed'; code: 'ACCESS_DENIED' | 'REQUEST_REJECTED' | 'EXECUTION_UNKNOWN' };

/** A trusted host adapter. It owns authentication and must not perform automatic retries. */
export interface Provider {
  readonly name: string;
  readonly models: readonly string[];
  readonly capabilities: readonly Judgment['type'][];
  readonly maxRequestBytes?: number;
  readonly imageFormats?: readonly ImageFormat[];
  execute(request: ProviderRequest, options: { signal: AbortSignal; timeoutMs: number }): Promise<ProviderResult>;
}

export type AttemptResult = (Failure & { retryAfterMs?: number }) | {
  status: 'success'; model: string | null; usage?: ProviderUsage; values: Map<string, ProviderAnswer>;
};
export interface PreparedRequest {
  body: RequestBody | ProviderRequest;
  send(signal: AbortSignal, timeoutMs: number): Promise<AttemptResult>;
}
export type BuildRequest = (state: ProviderRequest['state']) => PreparedRequest;
export interface AnswerTarget { key: string; name: string; offset: number }
export interface BatchInput {
  state: ScalarFields;
  candidates: ScalarFields[];
  questions: { name: string; definition: ProviderQuestion }[];
  batchSize: number;
  tokenRateLimit?: number;
}
export interface PreparedBatch extends PreparedRequest {
  count: number;
  answers: AnswerTarget[];
  estimatedTokens: number;
}
export interface Adapter {
  target: { provider: string; model: string; endpoint: string };
  maxBytes?: number;
  imageFormats?: readonly ImageFormat[];
  minImageSide?: number;
  experimentalImages?: boolean;
  imageOverhead?(count: number): number | Failure;
  prepare(questions: ProviderRequest['questions']): BuildRequest | Failure;
  batch?(input: BatchInput): PreparedBatch[] | Failure;
  connect?(): Failure | undefined;
}

export function validProviderName(name: unknown): name is string {
  return typeof name === 'string' && /^[a-z][a-z0-9_-]{0,62}$/.test(name) && name !== 'typesafe';
}
export function validModelId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(id);
}
export function probability(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

// Account for rounded model outputs, but never silently normalize incomplete or invalid data.
const distributionTolerance = 0.001;
export function readDistribution(values: Record<string, unknown>, keys: readonly string[]) {
  if (Object.keys(values).length !== keys.length) return;
  const entries: [string, number][] = [];
  let total = 0;
  for (const key of keys) {
    const p = values[key];
    if (!Object.hasOwn(values, key) || !probability(p)) return;
    total += p;
    entries.push([key, p]);
  }
  if (Math.abs(total - 1) > distributionTolerance + Number.EPSILON * keys.length) return;
  return Object.fromEntries(entries);
}

export function tokens(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}
