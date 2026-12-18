import { Ajv2020 } from 'ajv/dist/2020.js';
import schema from '../../schemas/recipe.v1.json' with { type: 'json' };
import { preparePolicy } from '../core/engine.ts';
import { failure, type Failure } from '../core/result.ts';
import type { Judgment, Policy, PreparedPolicy } from '../core/types.ts';

type Fields = Record<string, 'string' | 'number' | 'boolean'>;

export interface Recipe extends Policy {
  schema_version: '1';
  name: string;
  version: string;
  description?: string;
  input?: { context?: Fields; item?: Fields };
  judgments: Record<string, Judgment & { question: string; state?: Record<string, string> }>;
}

const validate = new Ajv2020({ ownProperties: true }).compile<Recipe>(schema);

export function prepareRecipe(recipe: unknown): Failure | { status: 'success'; recipe: Recipe; policy: PreparedPolicy } {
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
  const policy = preparePolicy(recipe);
  return policy.status === 'failed' ? policy : { status: 'success', recipe, policy };
}

export function compileRecipe(recipe: unknown): PreparedPolicy | Failure {
  const result = prepareRecipe(recipe);
  return result.status === 'failed' ? result : result.policy;
}
