import { parseArgs } from 'node:util';
import { discoverProject, type Project } from '../config/project.ts';
import { failure, type Failure } from '../core/result.ts';
import { planRun, preview, type Plan } from '../runtime/plan.ts';
import { askDefinition, planAsk, planShortcut, shortcutDefinition, shortcuts, type QuestionOptions, type Shortcut } from '../runtime/shortcuts.ts';
import type { ClientConfig, RunOptions } from '../runtime/types.ts';
import { isRow, own } from '../security/fields.ts';
import { loadDocument } from './documents.ts';
import { executionFlags, executionSettings, flag, list, text, withInterrupt } from './execution.ts';
import { renderJsonl, writeLine } from './output.ts';

type Command = 'run' | 'ask' | Shortcut;
const commands = new Set<string>(['run', 'ask', ...shortcuts]);
function isLiveCommand(name?: string): name is Command {
  return name !== undefined && commands.has(name);
}

const common = {
  ...executionFlags, input: text, 'return-fields': text, 'id-field': text, format: text, stream: flag, order: text,
  'allow-image-file': text, 'export-recipe': text,
};
const numeric = ['fields', 'image-fields', 'threshold', 'accept', 'reject'] as const;
const flags = {
  run: [], ask: [], rank: numeric,
  check: [...numeric, 'criteria', 'yes', 'no'],
  choose: ['fields', 'image-fields', 'criteria', 'options', 'exists'],
  score: [...numeric, 'criteria', 'level'],
  classify: [...numeric, 'criteria', 'labels'],
} as const;
type ExtraFlag = (typeof flags)[Command][number];
type Values = Partial<Record<ExtraFlag, string[]>>;

function parse(command: Command, args: string[]) {
  const extra: Record<string, typeof text> = Object.fromEntries(flags[command].map((key) => [key, text]));
  return parseArgs({ args, options: { ...common, ...extra }, allowPositionals: true });
}

type Criteria = Pick<QuestionOptions, 'criteria' | 'labels' | 'options' | 'exists' | 'levels'>;

function readCriteria(command: Command, args: Values): Criteria | Failure {
  const { yes, no, options, exists, level, labels, criteria } = args;
  if (criteria) {
    if (yes || no || options || exists || level || labels || criteria[0] === '-') {
      return failure('INVALID_ARGUMENTS', 'Use a criteria file or inline criteria, not both.');
    }
    const doc = loadDocument(criteria[0]!);
    if (doc.status === 'failed') return doc;
    if (command === 'check') return { criteria: doc.value };
    const allowed = command === 'choose' ? ['options', 'exists'] : command === 'score' ? ['levels'] : ['labels'];
    const data = doc.value;
    if (!isRow(data) || Object.keys(data).some((key) => !allowed.includes(key))) {
      return failure('INVALID_ARGUMENTS', `Expected only ${allowed.join(', ')} in the criteria file.`);
    }
    // Never let a criteria document set execution options or permissions.
    return Object.fromEntries(allowed.map((key) => [key, own(data, key)]));
  }
  if (yes || no) return { criteria: { true: yes?.[0], false: no?.[0] } };
  if (options || exists) return { options: options && list(options[0]!), exists: exists?.[0] };
  if (level) return { levels: level };
  if (labels) return { labels: list(labels[0]!) };
  return {};
}

async function prepare(command: Command, subject: string, values: Values & { input?: string[] },
  config: ClientConfig, request: RunOptions, project: Project): Promise<Plan> {
  const path = values.input![0]!;
  if (command === 'run' || command === 'ask') {
    if (subject === '-') return failure('INVALID_ARGUMENTS', 'Specify a definition file and use stdin only for the input.');
    const definition = command === 'run' ? (await import('../recipes/registry.ts')).resolveRecipe(subject, project) : loadDocument(subject);
    if (definition.status === 'failed') return definition;
    const input = loadDocument(path);
    if (input.status === 'failed') return input;
    return command === 'ask' ? planAsk(config, definition.value, input.value, request)
      : planRun(config, definition.value, input.value, request);
  }
  const options = definitionOptions(command, values);
  if ('error' in options) return options;
  const input = loadDocument(path, 'text-input');
  return input.status === 'failed' ? input : planShortcut(config, command, subject, input.value, { ...request, ...options });
}

function definitionOptions(command: Shortcut, values: Values): QuestionOptions | Failure {
  const criteria = readCriteria(command, values);
  if ('error' in criteria) return criteria;
  const options: QuestionOptions = { ...criteria };
  if (values.fields) options.fields = list(values.fields[0]!);
  if (values['image-fields']) options.imageFields = list(values['image-fields'][0]!);
  for (const key of ['threshold', 'accept', 'reject'] as const) {
    const value = values[key]?.[0];
    if (value === undefined) continue;
    if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(String(value)) || !Number.isFinite(Number(value))) {
      return failure('INVALID_ARGUMENTS', `Expected a finite decimal for --${key}.`);
    }
    options[key] = Number(value);
  }
  return options;
}

async function exportCommand(command: Command, subject: string, values: Values & ReturnType<typeof parse>['values'], path: string) {
  const allowed = new Set<string>(['export-recipe', ...flags[command]]);
  if (command === 'run') allowed.add('project');
  if (Object.keys(values).some((key) => !allowed.has(key))) {
    return failure('INVALID_ARGUMENTS', 'Export accepts only definition options, not inputs, permissions or execution settings.');
  }
  const { writeRecipe } = await import('./export.ts');
  if (command === 'run') {
    const project = discoverProject(values.project?.[0]);
    if ('error' in project) return project;
    const source = (await import('../recipes/registry.ts')).resolveRecipe(subject, project);
    return source.status === 'failed' ? source : writeRecipe(source.value, path);
  }
  if (command === 'ask') {
    const source = loadDocument(subject);
    if (source.status === 'failed') return source;
    const definition = askDefinition(source.value);
    return 'error' in definition ? definition : writeRecipe(definition, path);
  }
  const options = definitionOptions(command, values);
  if ('error' in options) return options;
  const definition = shortcutDefinition(command, subject, options);
  return 'error' in definition ? definition : writeRecipe(definition, path);
}

export async function live(args: string[]) {
  const invalid = failure('INVALID_ARGUMENTS', 'Choose one input and either --preview or --execute. See --help.');
  const command = args[0];
  if (!isLiveCommand(command)) return invalid;
  let parsed;
  try {
    parsed = parse(command, args.slice(1));
  } catch {
    return failure('INVALID_ARGUMENTS', `Unsupported or incomplete option for ${command}. See --help.`);
  }
  const { positionals, values } = parsed;
  const exporting = values['export-recipe']?.[0];
  const needsSubject = command !== 'classify' && !(exporting && command === 'rank' && !positionals.length);
  if (positionals.length !== Number(needsSubject) ||
      Object.entries(values).some(([key, entries]) => (!['level', 'allow-image-file'].includes(key) && entries.length !== 1) || entries.some((v) => v === ''))) return invalid;
  if (exporting) return exportCommand(command, positionals[0] ?? '', values, exporting);
  if (!values.input?.[0]) return invalid;

  const format = values.format?.[0] ?? 'json';
  const order = values.order?.[0];
  if (!['json', 'jsonl', 'table', 'text'].includes(format) ||
      (values.stream && (format !== 'jsonl' || !values['best-effort'])) ||
      (order !== undefined && (!values.stream || (order !== 'completion' && order !== 'input')))) {
    return failure('INVALID_ARGUMENTS', 'Use json, jsonl, table or text. Streaming requires --format jsonl --best-effort, with optional --order input|completion.');
  }
  const present: typeof import('./human.ts').present = format === 'text' || format === 'table'
    ? (await import('./human.ts')).present : (result) => result;
  const settings = executionSettings(values);
  if ('error' in settings) return present(settings, format);
  const { config, project, controller, request } = settings;
  if (values['allow-image-file']) request.allowImageFiles = values['allow-image-file'];
  if (values.stream) request.onItem = writeLine;
  if (order) request.order = order;
  if (values['return-fields']) request.returnFields = list(values['return-fields'][0]!);
  if (values['id-field']) request.idField = values['id-field'][0]!;
  const plan = await prepare(command, positionals[0] ?? '', values, config, request, project);
  if (values.preview) return present(preview(plan), format);
  const { execute } = await import('../runtime/execute.ts');
  return withInterrupt(controller, async () => {
    const result = await execute(plan);
    return format === 'jsonl' ? await renderJsonl(result, Boolean(values.stream)) : present(result, format);
  });
}
