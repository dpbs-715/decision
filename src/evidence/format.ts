import { createHash } from 'node:crypto';
import type { Recipe } from '../recipes/recipe.ts';

// A single-run v1 reader must never pool items from independent evaluation cases.
export function evidenceVersion(evaluation: unknown, batchSize?: unknown) {
  // Old readers only associate a request with its first index.
  if (batchSize !== undefined) return evaluation === undefined ? 'batch-v1' : 'evaluation-batch-v1';
  return evaluation === undefined ? 1 : 'evaluation-v1';
}

export const predictionKinds = ['ranking', 'decision', 'choice', 'labels', 'score'] as const;
export type PredictionKind = (typeof predictionKinds)[number];

// Consecutive ranges of global item indices. No case context, display names or reference answers.
export interface EvaluationManifest {
  split: 'development' | 'holdout';
  prediction: PredictionKind;
  cases: { id: string; input_fingerprint: string; count: number }[];
}

export function fingerprint(value: unknown): string {
  const canonical = JSON.stringify(value, (_, entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    return Object.fromEntries(Object.keys(entry).sort().map((key) => [key, entry[key]]));
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function fingerprints(recipe: Recipe) {
  const { schema_version, input, judgments, metrics, decision, output } = recipe;
  return {
    recipe_fingerprint: fingerprint(recipe),
    judgment_fingerprint: fingerprint({ schema_version, input, judgments }),
    policy_fingerprint: fingerprint({ metrics, decision }),
    output_fingerprint: fingerprint(output ?? {}),
  };
}
