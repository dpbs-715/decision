import { failure, type Failure } from '../core/result.ts';
import { askDefinition, shortcutDefinition, shortcuts, type Questions } from '../runtime/shortcuts.ts';
import type { CheckOptions, ChooseOptions, ClassifyOptions, RankOptions, RunOptions, ScoreOptions } from '../runtime/types.ts';
import { isRow } from '../security/fields.ts';
import { declarative, prepareRecipe, type Recipe } from './recipe.ts';

type Definition<T> = Omit<T, keyof RunOptions>;
export type ExportSource = Recipe | { command: 'ask'; questions: Questions }
  | { command: 'check'; question: string; options?: Definition<CheckOptions> }
  | { command: 'choose'; question: string; options: Definition<ChooseOptions> }
  | { command: 'score'; question: string; options: Definition<ScoreOptions> }
  | { command: 'classify'; options: Definition<ClassifyOptions> }
  | { command: 'rank'; options?: Definition<RankOptions> };

// Only fixed definitions are portable. A user must still review free-form criteria for sensitive prose.
const localPath = /(?:^|[\s"'`=(])(?:\/\S|[a-z]:[\\/]|\\\\|file:|~\/)/i;
const embeddedData = /data:image\/|-----BEGIN [\w ]*PRIVATE KEY-----|\bbearer\s+\S+|\b(?:api[_-]?key|password|access[_-]?token)\s*[:=]\s*\S+/i;
function containsLocalData(value: unknown): boolean {
  if (typeof value === 'string') return localPath.test(value) || embeddedData.test(value);
  return isRow(value) || Array.isArray(value) ? Object.values(value).some(containsLocalData) : false;
}

export type ExportResult = Failure | { status: 'success'; recipe: Recipe };
export function portableRecipe(definition: unknown): ExportResult {
  const prepared = prepareRecipe(definition);
  if (prepared.status === 'failed') return prepared;
  if (containsLocalData(prepared.recipe)) {
    return failure('UNSAFE_EXPORT', 'Remove local paths, embedded images and secrets from the definition before exporting.');
  }
  return { status: 'success', recipe: prepared.recipe };
}

export function exportRecipe(source: ExportSource): ExportResult {
  if (!declarative(source) || !isRow(source)) return failure('UNSAFE_EXPORT', 'Export only plain declarative data.');
  if (!('command' in source)) return portableRecipe(source);
  const invalid = failure('INVALID_ARGUMENTS', 'Supply only a fixed question and compatible definition options.');
  if (source.command === 'ask') {
    if (Object.keys(source).some((key) => key !== 'command' && key !== 'questions')) return invalid;
    const definition = askDefinition(source.questions);
    return 'error' in definition ? definition : portableRecipe(definition);
  }
  const { command, options = {} } = source;
  if (!shortcuts.includes(command) || !isRow(options) || 'batchSize' in options || 'concurrency' in options || 'tokenRateLimit' in options) return invalid;
  const needsQuestion = command !== 'rank' && command !== 'classify';
  if (Object.keys(source).some((key) => key !== 'command' && key !== 'options' && !(needsQuestion && key === 'question'))) return invalid;
  const definition = shortcutDefinition(command, 'question' in source ? source.question : '', options);
  return 'error' in definition ? definition : portableRecipe(definition);
}
