import { failure, type Failure } from '../core/result.ts';
import type { Decision, MetricResult, PreparedPolicy, SimulationItem, Verdict } from '../core/types.ts';
import { compileRecipe } from '../recipes/recipe.ts';
import { runSimulation } from './simulate.ts';
import { compare, type Difference } from './compare.ts';
import { validateSuite } from './suite-schema.ts';

type Outcome = { status?: 'success' | 'failed'; error?: { code: string } };
type ExpectedValues = {
  decision?: Verdict | { status: 'matched' };
  judgments?: SimulationItem['judgments'];
  metrics?: Record<string, Partial<MetricResult>>;
  rule_hits?: readonly number[];
};
type Rows = readonly (ExpectedValues & { id?: string; index?: number; rank?: number })[];
type Groups = Partial<Record<Decision, Rows>>;
type Batch = {
  total?: number;
  completeness?: 'complete' | 'incomplete';
  items?: Rows;
  groups?: Groups;
  single?: { matched?: Record<string, Rows>; no_match?: Rows; uncertain?: Rows; conflict?: Rows };
  multiple?: Record<string, Groups>;
};
type TestCase = { name: string; tolerance?: number } & (
  | { judgments: SimulationItem['judgments']; expect: Outcome & ExpectedValues }
  | { items: readonly SimulationItem[]; expect: Outcome & Batch }
);

export interface TestSuite {
  cases: readonly TestCase[];
}

export type TestResult = Failure | {
  status: 'success';
  source: 'simulated';
  total: number;
  passed: number;
  failed: number;
  cases: { name: string; passed: boolean; differences: Difference[] }[];
};

function evaluateCase(policy: PreparedPolicy, entry: TestCase) {
  if ('items' in entry) return runSimulation(policy, entry.items);
  // Single-item assertions examine the decision even when its output group is hidden.
  const result = policy.evaluate([{ judgments: entry.judgments }]);
  if (result.status === 'failed') return result;
  return { status: result.status, ...result.all[0] };
}

export function runTests(recipe: unknown, suite: unknown): TestResult {
  const policy = compileRecipe(recipe);
  if (policy.status === 'failed') return policy;
  if (!validateSuite(suite)) {
    const path = validateSuite.errors![0]!.instancePath;
    return failure('INVALID_TEST_SUITE', `Invalid test suite at ${path || '/'}. Provide nonempty cases with explicit expectations.`);
  }
  const cases = suite.cases.map((entry) => {
    const actual = evaluateCase(policy, entry);
    const differences = compare(entry.expect, actual, entry.tolerance ?? 0);
    return { name: entry.name, passed: differences.length === 0, differences };
  });
  const passed = cases.filter((entry) => entry.passed).length;
  return {
    status: 'success', source: 'simulated', total: cases.length,
    passed, failed: cases.length - passed, cases,
  };
}
