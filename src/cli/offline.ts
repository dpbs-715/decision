import { parseArgs } from 'node:util';
import { discoverProject } from '../config/project.ts';
import { failure, type Failure } from '../core/result.ts';
import { replayFile, type ReplayResult } from '../evidence/replay.ts';
import { companion } from '../recipes/files.ts';
import { resolveRecipe } from '../recipes/registry.ts';
import { simulateDocument, type SimulationResult } from '../testing/simulate.ts';
import { runTests, type TestResult } from '../testing/suite.ts';
import { loadDocument } from './documents.ts';
import { present, type Presentation } from './human.ts';

const text = { type: 'string', multiple: true } as const;
const invalid = () => failure('INVALID_ARGUMENTS', 'Check the command and its options. See --help.');

function parse(args: string[]) {
  return parseArgs({
    args, allowPositionals: true,
    options: { input: text, cases: text, recipe: text, project: text, format: text, 'allow-partial': { type: 'boolean', multiple: true } },
  });
}

export function offline(args: string[]): Presentation<ReplayResult | SimulationResult | TestResult> {
  let parsed;
  try {
    parsed = parse(args);
  } catch {
    return invalid();
  }
  const format = parsed.values.format?.[0] ?? 'json';
  if (!['json', 'table', 'text'].includes(format) || (parsed.values.format?.length ?? 0) > 1) return invalid();
  return present(evaluate(parsed), format);
}

function evaluate({ positionals, values }: ReturnType<typeof parse>): Failure | ReplayResult | SimulationResult | TestResult {
  const [command, path] = positionals;
  if (positionals.length !== 2 || !path || path === '-' ||
      Object.values(values).some((args) => args.length !== 1 || !args[0])) return invalid();
  const replacement = values.recipe?.[0];
  const partial = values['allow-partial'];
  if (command === 'replay') {
    if (values.input || values.cases || (values.project && !replacement)) return invalid();
    if (!replacement) return replayFile(path, undefined, { allowPartial: Boolean(partial) });
  } else if (replacement || partial || (command !== 'simulate' && command !== 'test')) return invalid();
  if (command === 'simulate' && (!values.input || values.cases)) return invalid();
  if (command === 'test' && values.input) return invalid();

  const project = discoverProject(values.project?.[0]);
  if ('error' in project) return project;
  const recipe = resolveRecipe(replacement ?? path, project);
  if (recipe.status === 'failed') return recipe;
  if (command === 'replay') return replayFile(path, recipe.value, { allowPartial: Boolean(partial) });
  if (command === 'simulate') {
    const items = loadDocument(values.input![0]!);
    return items.status === 'failed' ? items : simulateDocument(recipe.value, items.value);
  }
  const tests = values.cases ? loadDocument(values.cases[0]!) : companion(recipe);
  return tests.status === 'failed' ? tests : runTests(recipe.value, tests.value);
}
