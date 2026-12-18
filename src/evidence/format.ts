import { createHash } from 'node:crypto';
import type { Recipe } from '../recipes/recipe.ts';

export const formatVersion = 1;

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
