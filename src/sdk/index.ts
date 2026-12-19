import { selectConfig } from '../config/profiles.ts';
import { discoverProject } from '../config/project.ts';
import type { ProbabilityItem } from '../core/probabilities.ts';
import { evaluate as evaluateDataset, previewEvaluation, runEvaluation as runDataset } from '../evaluation/run.ts';
import type { EvaluateOptions, EvaluationDataset, EvaluationRunOptions } from '../evaluation/types.ts';
import type { CustomDecision, SimulationItem } from '../core/types.ts';
import { replayFile, type ReplayOptions, type ReplayResult } from '../evidence/replay.ts';
import type { Recipe } from '../recipes/recipe.ts';
import { execute } from '../runtime/execute.ts';
import { planRun, planWithDecision, preview } from '../runtime/plan.ts';
import { planAsk, planShortcut, type Questions } from '../runtime/shortcuts.ts';
import type {
  CheckOptions, ChooseOptions, ClassifyOptions, ClientConfig, RankOptions, RunInput, RunOptions, ScoreOptions, TextInput,
} from '../runtime/types.ts';
import { simulateDocument, type SimulationResult } from '../testing/simulate.ts';
import { runTests, type TestResult, type TestSuite } from '../testing/suite.ts';

export type { ProbabilityItem, Recipe, ReplayResult, SimulationItem, SimulationResult, TestResult, TestSuite };
export type {
  Condition, CustomDecision, Decision, DecisionPolicy, Judgment, Metric, MetricResult, ResultRow, Verdict,
} from '../core/types.ts';

export type SimulationInput = SimulationItem | readonly SimulationItem[];

export type {
  CheckOptions, ChooseOptions, ClassifyOptions, ClientConfig, Questions, RankOptions, RunInput, RunOptions, ScoreOptions, TextInput,
};
export { loadRecipe } from '../recipes/registry.ts';
export { exportRecipe, type ExportSource } from '../recipes/export.ts';
export { scorePredictions } from '../evaluation/score.ts';
export { inputFingerprint, scoreDataset } from '../evaluation/dataset.ts';
export { compareReports } from '../evaluation/compare.ts';
export { replayEvaluation, scoreEvidence, type EvidenceScoreOptions } from '../evaluation/evidence.ts';
export type { EvaluationResult, EvaluationRunResult } from '../evaluation/run.ts';
export type { PredictionKind } from '../evidence/format.ts';
export type {
  CaseScore, ComparisonReport, EvaluateOptions, EvaluationDataset, EvaluationReport, EvaluationRunOptions,
  GateResult, Gates, Gold, MetricDiff, Prediction, PredictionReport,
  ScoreOptions as EvaluationOptions, ScoreReport,
} from '../evaluation/types.ts';
export type { ReplayOptions };
export type { ImageFormat, ImageInput, ImagePreview, ProviderImage } from '../security/images.ts';
export type {
  Provider, ProviderAnswer, ProviderQuestion, ProviderRequest, ProviderResult, ProviderUsage, RequestBody,
} from '../providers/contract.ts';
export type { RunResult, PreviewResult, StreamItem, Transport } from '../runtime/types.ts';

export class Client {
  readonly #config: ClientConfig;

  static fromProfile(name?: string, options: { project?: string } = {}) {
    const project = options.project === undefined ? {} : discoverProject(options.project);
    if ('error' in project) return project;
    const config = selectConfig(name === undefined ? {} : { profile: name }, project);
    if ('error' in config) return config;
    return { status: 'success' as const, client: new Client(config) };
  }

  constructor(config: ClientConfig = { model: '' }) {
    this.#config = config;
  }

  preview(recipe: Recipe, input: RunInput, options: RunOptions = {}) {
    return preview(planRun(this.#config, recipe, input, options));
  }

  run(recipe: Recipe, input: RunInput, options: RunOptions = {}) {
    return execute(planRun(this.#config, recipe, input, options));
  }

  runWithDecision(recipe: Recipe, input: RunInput, decide: CustomDecision, options: RunOptions = {}) {
    return execute(planWithDecision(this.#config, recipe, input, decide, options));
  }

  previewEvaluation(recipe: Recipe, dataset: EvaluationDataset, options: EvaluationRunOptions = {}) {
    return previewEvaluation(this.#config, recipe, dataset, options);
  }

  runEvaluation(recipe: Recipe, dataset: EvaluationDataset, options: EvaluationRunOptions) {
    return runDataset(this.#config, recipe, dataset, options);
  }

  evaluate(recipe: Recipe, dataset: EvaluationDataset, options: EvaluateOptions = {}) {
    return evaluateDataset(this.#config, recipe, dataset, options);
  }

  previewAsk(questions: Questions, input: RunInput, options: RunOptions = {}) {
    return preview(planAsk(this.#config, questions, input, options));
  }

  ask(questions: Questions, input: RunInput, options: RunOptions = {}) {
    return execute(planAsk(this.#config, questions, input, options));
  }

  previewCheck(question: string, input: TextInput, options: CheckOptions = {}) {
    return preview(planShortcut(this.#config, 'check', question, input, options));
  }

  check(question: string, input: TextInput, options: CheckOptions = {}) {
    return execute(planShortcut(this.#config, 'check', question, input, options));
  }

  previewChoose(question: string, input: TextInput, options: ChooseOptions) {
    return preview(planShortcut(this.#config, 'choose', question, input, options));
  }

  choose(question: string, input: TextInput, options: ChooseOptions) {
    return execute(planShortcut(this.#config, 'choose', question, input, options));
  }

  previewScore(question: string, input: TextInput, options: ScoreOptions) {
    return preview(planShortcut(this.#config, 'score', question, input, options));
  }

  score(question: string, input: TextInput, options: ScoreOptions) {
    return execute(planShortcut(this.#config, 'score', question, input, options));
  }

  previewClassify(input: TextInput, options: ClassifyOptions) {
    return preview(planShortcut(this.#config, 'classify', '', input, options));
  }

  classify(input: TextInput, options: ClassifyOptions) {
    return execute(planShortcut(this.#config, 'classify', '', input, options));
  }

  previewRank(query: string, items: TextInput, options: RankOptions = {}) {
    return preview(planShortcut(this.#config, 'rank', query, items, options));
  }

  rank(query: string, items: TextInput, options: RankOptions = {}) {
    return execute(planShortcut(this.#config, 'rank', query, items, options));
  }

  replay(path: string, recipe?: Recipe, options?: ReplayOptions): ReplayResult {
    return replayFile(path, recipe, options);
  }

  simulate(recipe: Recipe, input: SimulationInput): SimulationResult {
    return simulateDocument(recipe, input);
  }

  test(recipe: Recipe, suite: TestSuite): TestResult {
    return runTests(recipe, suite);
  }
}

export function check(config: ClientConfig, ...args: Parameters<Client['check']>) {
  return new Client(config).check(...args);
}

export function choose(config: ClientConfig, ...args: Parameters<Client['choose']>) {
  return new Client(config).choose(...args);
}

export function score(config: ClientConfig, ...args: Parameters<Client['score']>) {
  return new Client(config).score(...args);
}

export function classify(config: ClientConfig, ...args: Parameters<Client['classify']>) {
  return new Client(config).classify(...args);
}

export function rank(config: ClientConfig, ...args: Parameters<Client['rank']>) {
  return new Client(config).rank(...args);
}

export function ask(config: ClientConfig, ...args: Parameters<Client['ask']>) {
  return new Client(config).ask(...args);
}

export function run(config: ClientConfig, ...args: Parameters<Client['run']>) {
  return new Client(config).run(...args);
}

export function runWithDecision(config: ClientConfig, ...args: Parameters<Client['runWithDecision']>) {
  return new Client(config).runWithDecision(...args);
}

export function runEvaluation(config: ClientConfig, ...args: Parameters<Client['runEvaluation']>) {
  return new Client(config).runEvaluation(...args);
}

export function evaluate(config: ClientConfig, ...args: Parameters<Client['evaluate']>) {
  return new Client(config).evaluate(...args);
}

export function replay(path: string, recipe?: Recipe, options?: ReplayOptions): ReplayResult {
  return new Client().replay(path, recipe, options);
}

export function simulate(recipe: Recipe, input: SimulationInput): SimulationResult {
  return new Client().simulate(recipe, input);
}

export function test(recipe: Recipe, suite: TestSuite): TestResult {
  return new Client().test(recipe, suite);
}
