import { Ajv2020 } from 'ajv/dist/2020.js';
import type { PreparedPolicy, SimulationItem, Output } from '../core/types.ts';
import { failure, type Failure } from '../core/result.ts';
import { compileRecipe } from '../recipes/recipe.ts';

export const validator = new Ajv2020({ ownProperties: true });
export const judgmentsSchema = {
  type: 'object', additionalProperties: { anyOf: [{ type: 'number' }, { type: 'string' }, { type: 'null' }] },
};
export const itemsSchema = {
  type: 'array', minItems: 1,
  items: {
    type: 'object', required: ['judgments'], additionalProperties: false,
    properties: { id: { type: 'string' }, judgments: judgmentsSchema },
  },
};
const validateItems = validator.compile<SimulationItem[]>(itemsSchema);

export type SimulationResult = Failure | ({
  status: 'success';
  source: 'simulated';
  completeness: 'complete' | 'incomplete';
  total: number;
} & Output);

export function simulateDocument(recipe: unknown, input: unknown): SimulationResult {
  const policy = compileRecipe(recipe);
  if (policy.status === 'failed') return policy;
  return runSimulation(policy, input);
}

export function runSimulation(policy: PreparedPolicy, input: unknown): SimulationResult {
  const items = Array.isArray(input) ? input : [input];
  if (!validateItems(items)) {
    const issue = validateItems.errors![0]!;
    return failure('INVALID_INPUT', `Input ${issue.instancePath || '/'} ${issue.message}.`);
  }
  const result = policy.evaluate(items);
  if (result.status === 'failed') return result;
  return {
    status: 'success', source: 'simulated', completeness: result.completeness, total: result.all.length,
    ...result.output,
  };
}
