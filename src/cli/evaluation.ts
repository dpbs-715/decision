import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { discoverProject } from '../config/project.ts';
import { failure, type Failure } from '../core/result.ts';
import { compareDocuments } from '../evaluation/compare.ts';
import { scoreDatasetDocuments } from '../evaluation/dataset.ts';
import { scoreEvidenceFile } from '../evaluation/evidence.ts';
import { evaluate, finishEvaluation, previewEvaluation, runEvaluation } from '../evaluation/run.ts';
import { scoreDocuments, validReport } from '../evaluation/score.ts';
import type { ScoreOptions } from '../evaluation/types.ts';
import { validOptions } from '../evaluation/validation.ts';
import { predictionKinds } from '../evidence/format.ts';
import { resolveRecipe } from '../recipes/registry.ts';
import { isRow } from '../security/fields.ts';
import { loadDocument } from './documents.ts';
import { executionFlags, executionSettings, flag, text, withInterrupt } from './execution.ts';
import { present } from './human.ts';

const invalid = () => failure('INVALID_ARGUMENTS', 'Select a recipe with --preview or --execute, or use saved predictions or evidence. See eval --help.');

function settings(file?: string): { options: ScoreOptions; baseline?: string } | Failure {
  if (!file) return { options: {} };
  const doc = loadDocument(file);
  if (doc.status === 'failed') return doc;
  const problem = failure('INVALID_EVALUATION', 'Invalid evaluation configuration.');
  if (!isRow(doc.value)) return problem;
  const { baseline, ...options } = doc.value;
  if (!validOptions(options)) return problem;
  if (baseline === undefined) return { options };
  if (typeof baseline !== 'string' || !baseline.trim() || baseline === '-' || file === '-') return problem;
  return { options, baseline: resolve(dirname(file), baseline) };
}

function loadDataset(file?: string, candidates?: string) {
  if (!file) return { status: 'success' as const, value: undefined };
  const source = loadDocument(file);
  if (source.status === 'failed' || !candidates) return source;
  if (!isRow(source.value) || 'items' in source.value) return invalid();
  const shared = loadDocument(candidates, 'records');
  if (shared.status === 'failed') return shared;
  const items = isRow(shared.value) ? shared.value.items : shared.value;
  if (!Array.isArray(items)) return failure('INVALID_CANDIDATES', 'Expected a candidate array or a document with items.');
  return { status: 'success' as const, value: { ...source.value, items } };
}

function loadReport(path: string) {
  const doc = loadDocument(path);
  if (doc.status === 'failed') return doc;
  const value = isRow(doc.value) && doc.value.kind === 'evaluation' ? doc.value.score : doc.value;
  return validReport(value) ? { status: 'success' as const, value } : failure('INVALID_REPORT', 'Provide an intact v1 score report.');
}

function parse(args: string[]) {
  return parseArgs({ args, allowPositionals: true, options: {
    ...executionFlags, prediction: text, predictions: text, gold: text, config: text, baseline: text, dataset: text,
    candidates: text, format: text, evidence: text, recipe: text, 'allow-partial': flag, 'require-pass': flag,
  } });
}
type Values = ReturnType<typeof parse>['values'];

function scoreSaved(values: Values, options: ScoreOptions, dataset: unknown, gold: unknown) {
  const evidence = values.evidence?.[0];
  if (evidence) {
    let recipe: unknown;
    if (values.recipe) {
      const project = discoverProject();
      if ('error' in project) return project;
      const replacement = resolveRecipe(values.recipe[0]!, project);
      if (replacement.status === 'failed') return replacement;
      recipe = replacement.value;
    }
    return scoreEvidenceFile(evidence, gold, { recipe, dataset, scoring: options, allowPartial: Boolean(values['allow-partial']) });
  }
  const inputs = loadDocument(values.predictions![0]!, 'records');
  if (inputs.status === 'failed') return inputs;
  return dataset === undefined ? scoreDocuments(inputs.value, gold, options) : scoreDatasetDocuments(dataset, inputs.value, gold, options);
}

function compare(first: string, second: string | undefined, reference: string | undefined, options: ScoreOptions) {
  if (options.k || options.relevance_threshold !== undefined) return invalid();
  const path = second ? first : reference;
  if (!path) return invalid();
  const before = loadReport(path);
  if (before.status === 'failed') return before;
  const after = loadReport(second ?? first);
  if (after.status === 'failed') return after;
  return compareDocuments(before.value, after.value, options.gates);
}

export async function evaluateCommand(args: string[]) {
  let parsed;
  try { parsed = parse(args); } catch { return invalid(); }
  const { positionals, values } = parsed;
  const [command, first, second] = positionals;
  if (Object.values(values).some((entries) => entries.length !== 1 || !entries[0])) return invalid();
  const format = values.format?.[0] ?? 'json';
  if (!['json', 'text', 'table'].includes(format)) return invalid();
  const { predictions, evidence, candidates, dataset, gold, config, baseline } = values;
  const saved = Boolean(predictions || evidence);
  const offline = saved || command === 'score' || command === 'compare';
  if (offline && (values.prediction || Object.keys(executionFlags).some((key) => Object.hasOwn(values, key)))) return invalid();
  if ((predictions && evidence) || (!evidence && (values.recipe || values['allow-partial'])) ||
      (candidates && !dataset) || evidence?.[0] === '-' || values.recipe?.[0] === '-' ||
      [predictions?.[0], gold?.[0], dataset?.[0], candidates?.[0], config?.[0], baseline?.[0], first, second].filter((file) => file === '-').length > 1) return invalid();
  if (command === 'run' && (gold || config || baseline || values['require-pass'])) return invalid();
  const settingsResult = settings(config?.[0]);
  if ('error' in settingsResult) return settingsResult;
  const { options } = settingsResult;
  const reference = baseline?.[0] ?? settingsResult.baseline;
  if (command === 'compare') {
    if (!first || positionals.length > 3 || saved || gold || dataset || (second && baseline)) return invalid();
    return present(compare(first, second, reference, options), format);
  }
  if (offline) {
    if (!saved || (!gold && !dataset) || (command === 'score' && reference) ||
        positionals.length !== (command === 'score' ? 1 : 0)) return invalid();
  } else if (!dataset || positionals.length !== (command === 'run' ? 2 : 1) || (values.preview && values['require-pass'])) return invalid();

  const base = reference ? loadReport(reference) : undefined;
  if (base?.status === 'failed') return base;
  const data = loadDataset(dataset?.[0], candidates?.[0]);
  if (data.status === 'failed') return data;
  const answers = gold && !values.preview ? loadDocument(gold[0]!, 'records') : { status: 'success' as const, value: [] };
  if (answers.status === 'failed') return answers;
  if (offline) {
    const score = (settings: ScoreOptions) => scoreSaved(values, settings, data.value, answers.value);
    return present(command === 'score' ? score(options) : finishEvaluation(score, options, base?.value), format);
  }
  const subject = command === 'run' ? first : command;
  const prediction = predictionKinds.find((kind) => kind === values.prediction?.[0]);
  if (!subject || subject === '-' || (values.prediction && !prediction)) return invalid();
  const runtime = executionSettings(values);
  if ('error' in runtime) return present(runtime, format);
  const recipe = resolveRecipe(subject, runtime.project);
  if (recipe.status === 'failed') return recipe;
  const request = { ...runtime.request, ...(prediction && { prediction }) };
  if (values.preview) return present(previewEvaluation(runtime.config, recipe.value, data.value, request), format);
  if (command === 'run') {
    return present(await withInterrupt(runtime.controller, () => runEvaluation(runtime.config, recipe.value, data.value, request)), format);
  }
  const result = await withInterrupt(runtime.controller, () => evaluate(runtime.config, recipe.value, data.value, {
    ...request, scoring: options, ...(base && { baseline: base.value }), gold: answers.value,
  }));
  return present(result, format);
}
