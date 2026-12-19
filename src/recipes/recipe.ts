import { Ajv2020 } from 'ajv/dist/2020.js';
import schema from '../../schemas/recipe.v1.json' with { type: 'json' };
import { preparePolicy } from '../core/engine.ts';
import { encodedImage } from '../security/fields.ts';
import { failure, type Failure } from '../core/result.ts';
import type { CustomDecision, Judgment, Policy, PreparedPolicy } from '../core/types.ts';

export type FieldType = 'string' | 'number' | 'boolean' | 'image';
type Fields = Record<string, FieldType>;

export interface Recipe extends Policy {
  schema_version: '1';
  name: string;
  version: string;
  description?: string;
  input?: { context?: Fields; item?: Fields };
  judgments: Record<string, Judgment & { question: string; state?: Record<string, string> }>;
}

const validate = new Ajv2020({ ownProperties: true }).compile<Recipe>(schema);

// Reject executable values and accessors before either the validator or structuredClone reads them.
export function declarative(value: unknown, ancestors = new Set<object>()): boolean {
  if (typeof value === 'string') return !encodedImage(value);
  if (value === null || typeof value !== 'object') return value === null || typeof value === 'boolean' || Number.isFinite(value);
  if (ancestors.has(value) || ![Object.prototype, Array.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  ancestors.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (typeof key !== 'string' || !('value' in descriptor) || !declarative(descriptor.value, ancestors)) return false;
  }
  ancestors.delete(value);
  return true;
}

export function prepareRecipe(definition: unknown, custom?: CustomDecision): Failure | { status: 'success'; recipe: Recipe; policy: PreparedPolicy } {
  if (!declarative(definition)) return failure('INVALID_RECIPE', 'Recipes must contain only declarative data.');
  const recipe = structuredClone(definition);
  if (!validate(recipe)) {
    const issue = validate.errors![0]!;
    return failure('INVALID_RECIPE', `Recipe ${issue.instancePath || '/'} ${issue.message}.`);
  }
  for (const judgment of Object.values(recipe.judgments)) {
    for (const reference of Object.values(judgment.state ?? {})) {
      const [scope, field] = reference.split('.');
      const fields = scope === 'item' ? recipe.input?.item : recipe.input?.context;
      if (!fields || !Object.hasOwn(fields, field!)) {
        return failure('UNKNOWN_INPUT_FIELD', `Undeclared input field "${reference}".`);
      }
    }
  }
  const policy = preparePolicy(recipe, custom);
  return policy.status === 'failed' ? policy : { status: 'success', recipe, policy };
}

export function compileRecipe(recipe: unknown): PreparedPolicy | Failure {
  const result = prepareRecipe(recipe);
  return result.status === 'failed' ? result : result.policy;
}
