import { parseArgs } from 'node:util';
import { selectConfig } from '../config/profiles.ts';
import { discoverProject, type Project } from '../config/project.ts';
import { resolveRecipe } from '../recipes/registry.ts';
import { failure, type Failure } from '../core/result.ts';
import { execute } from '../runtime/execute.ts';
import { planRun, preview, type Plan } from '../runtime/plan.ts';
import { planAsk, planShortcut, shortcuts, type QuestionOptions, type Shortcut } from '../runtime/shortcuts.ts';
import type { ClientConfig, RunOptions } from '../runtime/types.ts';
import { isRow, own } from '../security/fields.ts';
import { loadDocument } from './documents.ts';
import { renderJsonl, writeLine } from './output.ts';
import { present } from './human.ts';

type Command = 'run' | 'ask' | Shortcut;
const commands = new Set<string>(['run', 'ask', ...shortcuts]);
export function isLiveCommand(name?: string): name is Command {
  return name !== undefined && commands.has(name);
}

const text = { type: 'string', multiple: true } as const;
const flag = { type: 'boolean', multiple: true } as const;
const common = {
  input: text, project: text, model: text, profile: text, auth: text, 'allow-fields': text, 'return-fields': text,
  record: text, 'record-dir': text, 'id-field': text, preview: flag, execute: flag, retries: text, 'best-effort': flag,
  concurrency: text, 'rate-limit': text, timeout: text, deadline: text, format: text, stream: flag, order: text,
};
const numeric = ['fields', 'threshold', 'accept', 'reject'] as const;
const flags = {
  run: [], ask: [], rank: numeric,
  check: [...numeric, 'criteria', 'yes', 'no'],
  choose: ['fields', 'criteria', 'options', 'exists'],
  score: [...numeric, 'criteria', 'level'],
  classify: [...numeric, 'criteria', 'labels'],
} as const;
type ExtraFlag = (typeof flags)[Command][number];
type Values = Partial<Record<ExtraFlag, string[]>>;

function parse(command: Command, args: string[]) {
  const extra: Record<string, typeof text> = Object.fromEntries(flags[command].map((key) => [key, text]));
  return parseArgs({ args, options: { ...common, ...extra }, allowPositionals: true });
}

const list = (value: string) => value.split(',').map((field) => field.trim());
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

function prepare(command: Command, subject: string, values: Values & { input?: string[] },
  config: ClientConfig, request: RunOptions, project: Project): Plan {
  const path = values.input![0]!;
  if (command === 'run' || command === 'ask') {
    if (subject === '-') return failure('INVALID_ARGUMENTS', 'Specify a definition file and use stdin only for the input.');
    const definition = command === 'run' ? resolveRecipe(subject, project) : loadDocument(subject);
    if (definition.status === 'failed') return definition;
    const input = loadDocument(path);
    if (input.status === 'failed') return input;
    return command === 'ask' ? planAsk(config, definition.value, input.value, request)
      : planRun(config, definition.value, input.value, request);
  }
  const criteria = readCriteria(command, values);
  if ('error' in criteria) return criteria;
  const options: QuestionOptions = { ...request, ...criteria };
  if (values.fields) options.fields = list(values.fields[0]!);
  for (const key of ['threshold', 'accept', 'reject'] as const) {
    const value = values[key]?.[0];
    if (value === undefined) continue;
    if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(String(value)) || !Number.isFinite(Number(value))) {
      return failure('INVALID_ARGUMENTS', `Expected a finite decimal for --${key}.`);
    }
    options[key] = Number(value);
  }
  const input = loadDocument(path, 'text-input');
  return input.status === 'failed' ? input : planShortcut(config, command, subject, input.value, options);
}

function duration(value: string) {
  const match = /^(\d+)(ms|s|m)$/.exec(value);
  if (!match) return NaN;
  return Number(match[1]) * (match[2] === 'm' ? 60_000 : match[2] === 's' ? 1_000 : 1);
}

async function runLive(plan: Plan, controller: AbortController, format: string, stream: boolean) {
  function interrupt() {
    if (controller.signal.aborted) process.exit(130);
    controller.abort();
  }
  process.on('SIGINT', interrupt);
  try {
    const result = await execute(plan);
    return format === 'jsonl' ? await renderJsonl(result, stream) : present(result, format);
  } finally {
    process.off('SIGINT', interrupt);
  }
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
  if (positionals.length !== (command === 'classify' ? 0 : 1) || !values.input?.[0] ||
      Object.entries(values).some(([key, entries]) => (key !== 'level' && entries.length !== 1) || entries.some((v) => v === '')) ||
      Boolean(values.preview) === Boolean(values.execute) ||
      (values.preview && (values.record || values['record-dir'])) ||
      (values.retries && !/^[012]$/.test(values.retries[0]!))) return invalid;

  const format = values.format?.[0] ?? 'json';
  const order = values.order?.[0];
  if (!['json', 'jsonl', 'table', 'text'].includes(format) ||
      (values.stream && (format !== 'jsonl' || !values['best-effort'])) ||
      (order !== undefined && (!values.stream || (order !== 'completion' && order !== 'input')))) {
    return failure('INVALID_ARGUMENTS', 'Use json, jsonl, table or text. Streaming requires --format jsonl --best-effort, with optional --order input|completion.');
  }
  for (const number of [values.concurrency?.[0], values['rate-limit']?.[0]]) {
    if (number !== undefined && !/^\d+$/.test(number)) return failure('INVALID_ARGUMENTS', 'Expected a positive integer limit.');
  }
  const project = discoverProject(values.project?.[0]);
  if ('error' in project) return present(project, format);
  const controller = new AbortController();
  const config = selectConfig({
    ...(values.model && { model: values.model[0]! }),
    ...(values.profile && { profile: values.profile[0]! }),
    ...(values.auth && { auth: values.auth[0]! }),
  }, project);
  if ('error' in config) return present(config, format);
  const request: RunOptions = {
    signal: controller.signal,
    ...(values.concurrency && { concurrency: Number(values.concurrency[0]) }),
    ...(values['rate-limit'] && { rateLimit: Number(values['rate-limit'][0]) }),
    ...(values.timeout && { timeoutMs: duration(values.timeout[0]!) }),
    ...(values.deadline && { deadlineMs: duration(values.deadline[0]!) }),
    ...(values.stream && { onItem: writeLine }), ...(order && { order }),
    allowFields: values['allow-fields'] ? list(values['allow-fields'][0]!) : [],
    returnFields: values['return-fields'] ? list(values['return-fields'][0]!) : [],
    ...(values['id-field'] && { idField: values['id-field'][0]! }),
    ...(values.retries && { retries: Number(values.retries[0]) }),
    ...(values.record && { record: values.record[0]! }),
    ...(values['record-dir'] && { recordDir: values['record-dir'][0]! }),
    ...(values['best-effort'] && { mode: 'best-effort' }),
  };
  const plan = prepare(command, positionals[0] ?? '', values, config, request, project);
  return values.preview ? present(preview(plan), format) : runLive(plan, controller, format, Boolean(values.stream));
}
