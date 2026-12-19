import { validJudgment } from '../core/engine.ts';
import { failure, type Failure } from '../core/result.ts';
import type { ClientConfig } from '../runtime/types.ts';
import { isRow } from '../security/fields.ts';
import {
  probability, readDistribution, tokens, validModelId, validProviderName, type Adapter, type AttemptResult,
  type Provider, type ProviderAnswer, type ProviderQuestion, type ProviderRequest,
} from './contract.ts';

const invalid = () => failure('INVALID_RESPONSE', 'The provider response did not match the request.');

function readAnswer(question: ProviderQuestion, raw: unknown): ProviderAnswer | undefined {
  if (!isRow(raw) || !validJudgment(question, raw.value)) return;
  const answer: ProviderAnswer = { value: raw.value };
  if (raw.confidence !== undefined) {
    if (!probability(raw.confidence)) return;
    answer.confidence = raw.confidence;
  }
  if (raw.probabilities !== undefined) {
    const distribution = raw.probabilities;
    if (!isRow(distribution) || question.type === 'probability') return;
    const keys = question.type === 'choice' ? question.options : question.levels?.map((_, i) => String(i));
    if (!keys) return;
    const values = readDistribution(distribution, keys);
    if (!values) return;
    answer.probabilities = values;
  }
  return answer;
}

// Only normalized values leave this boundary. In particular, never persist a provider's raw error or usage object.
function normalize(request: ProviderRequest, response: unknown): AttemptResult {
  if (!isRow(response)) return invalid();
  if (response.status === 'failed') {
    switch (response.code) {
      case 'TEMPORARY_FAILURE': {
        const delay = response.retryAfterMs ?? 0;
        if (typeof delay !== 'number' || !Number.isFinite(delay) || delay < 0) return invalid();
        return { ...failure('TEMPORARY_FAILURE', 'The provider did not accept the request.'), retryAfterMs: delay };
      }
      case 'ACCESS_DENIED': return failure('ACCESS_DENIED', 'Provider access denied.');
      case 'REQUEST_REJECTED': return failure('REQUEST_REJECTED', 'The provider rejected the request.');
      case 'EXECUTION_UNKNOWN': return failure('EXECUTION_UNKNOWN', 'The request may have run.');
      default: return invalid();
    }
  }
  const { model, answers, usage } = response;
  if (response.status !== 'success' || (model !== undefined && !validModelId(model)) || !isRow(answers) ||
      Object.keys(answers).length !== Object.keys(request.questions).length) return invalid();
  const values = new Map<string, ProviderAnswer>();
  for (const [key, question] of Object.entries(request.questions)) {
    if (!Object.hasOwn(answers, key)) return invalid();
    const answer = readAnswer(question, answers[key]);
    if (!answer) return invalid();
    values.set(key, answer);
  }
  const result = { status: 'success' as const, model: model ?? null, values };
  if (usage === undefined) return result;
  if (!isRow(usage) || !tokens(usage.input_tokens) || !tokens(usage.output_tokens)) return invalid();
  return { ...result, usage: { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens } };
}

async function attempt(execute: Provider['execute'], body: ProviderRequest, signal: AbortSignal, timeoutMs: number): Promise<AttemptResult> {
  const timer = new AbortController();
  const combined = AbortSignal.any([signal, timer.signal]);
  const stopped = Promise.withResolvers<Failure>();
  const cancel = () => stopped.resolve(signal.aborted
    ? failure('CANCELLED', 'Execution stopped.')
    : failure('REQUEST_TIMEOUT', 'The request timed out. Execution is unknown.'));
  if (combined.aborted) { cancel(); return stopped.promise; }
  combined.addEventListener('abort', cancel, { once: true });
  const handle = setTimeout(() => timer.abort(), timeoutMs);
  try {
    // Give each attempt an isolated copy. A provider cannot change the reference used to validate its reply or a retry.
    const pending = execute(structuredClone(body), { signal: combined, timeoutMs });
    const result = await Promise.race([pending, stopped.promise]);
    return combined.aborted ? stopped.promise : normalize(body, result);
  } finally {
    clearTimeout(handle);
    combined.removeEventListener('abort', cancel);
  }
}

export function customAdapter(config: ClientConfig): Adapter | Failure {
  const { provider, model } = config;
  if (!provider || !validProviderName(provider.name) || typeof provider.execute !== 'function' ||
      !Array.isArray(provider.models) || !provider.models.every(validModelId) || !Array.isArray(provider.capabilities) ||
      !provider.capabilities.every((kind) => ['probability', 'choice', 'score'].includes(kind)) ||
      (provider.imageFormats !== undefined && (!Array.isArray(provider.imageFormats) ||
        !provider.imageFormats.every((format) => format === 'png' || format === 'jpeg'))) ||
      (provider.maxRequestBytes !== undefined && (!Number.isSafeInteger(provider.maxRequestBytes) || provider.maxRequestBytes < 1)) ||
      'apiKey' in config || 'fetch' in config) {
    return failure('INVALID_PROVIDER', 'Use a trusted provider with a unique name, models, capabilities and its own authentication.');
  }
  if (!validModelId(model) || !provider.models.includes(model)) {
    return failure('INCOMPATIBLE_MODEL', 'The provider does not support this model.');
  }
  const { name, maxRequestBytes } = provider;
  const execute = provider.execute.bind(provider);
  return {
    target: { provider: name, model, endpoint: `sdk:${name}` },
    ...(maxRequestBytes && { maxBytes: maxRequestBytes }),
    ...(provider.imageFormats && { imageFormats: provider.imageFormats }),
    prepare(questions) {
      if (Object.values(questions).some(({ type }) => !provider.capabilities.includes(type))) {
        return failure('INCOMPATIBLE_MODEL', 'The provider does not support all requested judgment types.');
      }
      return (state) => {
        const body = { model, state, questions };
        return { body, send: (signal, timeoutMs) => attempt(execute, body, signal, timeoutMs) };
      };
    },
  };
}
