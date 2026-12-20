import { selectConfig } from '../config/profiles.ts';
import { discoverProject } from '../config/project.ts';
import { failure } from '../core/result.ts';
import type { RunOptions } from '../runtime/types.ts';

export const text = { type: 'string', multiple: true } as const;
export const flag = { type: 'boolean', multiple: true } as const;
export const executionFlags = {
  project: text, model: text, profile: text, auth: text, 'allow-fields': text, 'allow-images': text, record: text, 'record-dir': text,
  preview: flag, execute: flag, retries: text, 'best-effort': flag, concurrency: text, 'rate-limit': text, timeout: text, deadline: text,
  'batch-size': text, 'token-rate-limit': text,
};
type Values = { [K in keyof typeof executionFlags]?: (typeof executionFlags)[K]['type'] extends 'string' ? string[] : boolean[] };
export const list = (value: string) => value.split(',').map((field) => field.trim());

function size(value: string) {
  if (value === 'auto') return value;
  return /^\d+$/.test(value) ? Number(value) : NaN;
}

function duration(value: string) {
  const match = /^(\d+)(ms|s|m)$/.exec(value);
  if (!match) return NaN;
  return Number(match[1]) * (match[2] === 'm' ? 60_000 : match[2] === 's' ? 1_000 : 1);
}

export function executionSettings(values: Values) {
  if (Boolean(values.preview) === Boolean(values.execute) || (values.preview && (values.record || values['record-dir'])) ||
      (values.retries && !/^[012]$/.test(values.retries[0]!))) {
    return failure('INVALID_ARGUMENTS', 'Select --preview or --execute. Recording requires execution. Use zero to two retries.');
  }
  for (const number of [values['rate-limit']?.[0], values['token-rate-limit']?.[0]]) {
    if (number !== undefined && !/^\d+$/.test(number)) return failure('INVALID_ARGUMENTS', 'Expected a positive integer limit.');
  }
  const project = discoverProject(values.project?.[0]);
  if ('error' in project) return project;
  const config = selectConfig({
    ...(values.model && { model: values.model[0]! }),
    ...(values.profile && { profile: values.profile[0]! }),
    ...(values.auth && { auth: values.auth[0]! }),
  }, project);
  if ('error' in config) return config;
  const controller = new AbortController();
  const request: RunOptions = {
    signal: controller.signal,
    ...(values.concurrency && { concurrency: size(values.concurrency[0]!) }),
    ...(values['batch-size'] && { batchSize: size(values['batch-size'][0]!) }),
    ...(values['token-rate-limit'] && { tokenRateLimit: Number(values['token-rate-limit'][0]) }),
    ...(values['rate-limit'] && { rateLimit: Number(values['rate-limit'][0]) }),
    ...(values.timeout && { timeoutMs: duration(values.timeout[0]!) }),
    ...(values.deadline && { deadlineMs: duration(values.deadline[0]!) }),
    allowFields: values['allow-fields'] ? list(values['allow-fields'][0]!) : [],
    ...(values['allow-images'] && { allowImages: list(values['allow-images'][0]!) }),
    ...(values.retries && { retries: Number(values.retries[0]) }),
    ...(values.record && { record: values.record[0]! }),
    ...(values['record-dir'] && { recordDir: values['record-dir'][0]! }),
    ...(values['best-effort'] && { mode: 'best-effort' }),
  };
  return { project, config, controller, request };
}

export async function withInterrupt<T>(controller: AbortController, execute: () => Promise<T>) {
  function interrupt() {
    if (controller.signal.aborted) process.exit(130);
    controller.abort();
  }
  process.on('SIGINT', interrupt);
  try {
    return await execute();
  } finally {
    process.off('SIGINT', interrupt);
  }
}
