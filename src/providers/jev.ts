import { APIConnectionError, APIError, APITimeoutError, image, TypeSafeClient } from '@typesafe-ai/sdk';
import { failure, type Failure } from '../core/result.ts';
import type { ClientConfig, Transport } from '../runtime/types.ts';
import {
  probability, readDistribution, tokens, type Adapter, type JevQuestion, type ProviderAnswer,
  type ProviderQuestion, type RequestBody,
} from './contract.ts';

const origin = 'https://api.typesafe.ai';
export const endpoint = `${origin}/v1/systemone`;
const maxBodyBytes = 32 * 1024 * 1024;
const maxReferenceBytes = 65_536;
const referenceBytes = 40; // <image:32-hex-digits> in @typesafe-ai/sdk 0.7
const multipartEnvelopeBytes = 256;
const multipartAssetBytes = 512; // Conservative allowance for JSON metadata, part headers and boundary.
const models = new Set(['jev-1.13.0', 'jev-1.14.0', 'jev-1.16.0', 'jev-latest', 'jev-preview']);
export const supportedModel = (model: string) => models.has(model);

function questionFor(judgment: ProviderQuestion): JevQuestion | Failure {
  const instructions = judgment.question;
  switch (judgment.type) {
    case 'probability':
      return { type: 'noul', instructions, ...(judgment.criteria && { criteria: { ...judgment.criteria } }) };
    case 'choice':
      if (judgment.options.length > 255) return failure('INCOMPATIBLE_MODEL', 'Jev accepts at most 255 choices.');
      return { type: 'choice', instructions, criteria: Object.fromEntries(judgment.options.map((name) => [name, null])) };
    case 'score': {
      const { levels, scale } = judgment;
      if (!levels || levels.length > 10 || levels.length !== scale.max - scale.min + 1) {
        return failure('INCOMPATIBLE_MODEL', 'Jev requires 2 to 10 score descriptions, one per unit of the scale.');
      }
      return { type: 'score', instructions, criteria: [levels[0]!, levels[1]!, ...levels.slice(2)] };
    }
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readAnswer(question: JevQuestion, answer: unknown): ProviderAnswer | undefined {
  if (!record(answer) || answer.type !== question.type) return;
  if (question.type === 'noul') return probability(answer.noul) ? { value: answer.noul } : undefined;
  const { probabilities, confidence, legend } = answer;
  if (!record(probabilities) || !probability(confidence)) return;
  const keys = Object.keys(question.criteria);
  const distribution = readDistribution(probabilities, keys);
  if (!distribution) return;
  if (question.type === 'choice') {
    if (typeof answer.choice !== 'string' || !keys.includes(answer.choice)) return;
    return { value: answer.choice, probabilities: distribution, confidence };
  }
  if (typeof answer.score !== 'number' || !Number.isFinite(answer.score) || answer.score < 0 ||
      answer.score > keys.length - 1 || !record(legend) || Object.keys(legend).length !== keys.length ||
      !question.criteria.every((description, i) => legend[i] === description)) return;
  return { value: answer.score, probabilities: distribution, confidence };
}

function normalize(body: RequestBody, response: unknown) {
  const invalid = failure('INVALID_RESPONSE', 'The model response did not match the request.');
  if (!record(response) || !record(response.answers) || !record(response.usage)) return invalid;
  const { model, answers, usage: { input_tokens, output_tokens } } = response;
  if (typeof model !== 'string' || !/^jev-\d+\.\d+\.\d+$/.test(model) ||
      (body.model !== 'jev-latest' && body.model !== 'jev-preview' && model !== body.model) ||
      !tokens(input_tokens) || !tokens(output_tokens) || Object.keys(answers).length !== Object.keys(body.questions).length) {
    return invalid;
  }
  const values = new Map<string, ProviderAnswer>();
  for (const [key, question] of Object.entries(body.questions)) {
    const answer = readAnswer(question, answers[key]);
    if (!answer) return invalid;
    values.set(key, answer);
  }
  return { status: 'success' as const, model, values, usage: { input_tokens, output_tokens } };
}

// A lost response is not evidence that the remote operation never ran.
function connectionRefused(error: unknown) {
  if (!(error instanceof APIConnectionError) || error instanceof APITimeoutError) return false;
  const cause = error.cause;
  const reason = record(cause) && record(cause.cause) ? cause.cause : cause;
  return record(reason) && ['ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT'].includes(String(reason.code));
}

function providerError(error: unknown): Failure & { retryAfterMs?: number } {
  if (error instanceof APITimeoutError) return failure('REQUEST_TIMEOUT', 'The request timed out. Execution is unknown.');
  if (error instanceof APIError && [401, 403].includes(error.status)) {
    return failure('ACCESS_DENIED', 'TypeSafe denied access.');
  }
  if (connectionRefused(error) || (error instanceof APIError && [429, 529].includes(error.status))) {
    const headers = error instanceof APIError ? error.headers : undefined;
    const retry = headers?.get('retry-after');
    const delay = Number(headers?.get('retry-after-ms') ?? 0);
    const seconds = retry && !Number.isFinite(Number(retry)) ? Date.parse(retry) - Date.now() : Number(retry ?? 0) * 1000;
    const retryAfterMs = Math.max(0, delay, seconds);
    return { ...failure('TEMPORARY_FAILURE', 'The service did not accept the request.'), retryAfterMs };
  }
  if (error instanceof APIError && error.status < 500 && error.status !== 408) {
    return failure('REQUEST_REJECTED', 'TypeSafe rejected the request.');
  }
  return failure('EXECUTION_UNKNOWN', 'No usable response was received. The request may have run.');
}

export function jevAdapter(config: ClientConfig): Adapter | Failure {
  const { model } = config;
  if (!supportedModel(model)) return failure('INCOMPATIBLE_MODEL', 'Select a supported Jev model.');
  let send: ReturnType<typeof createJev>;
  return {
    target: { provider: 'typesafe', model, endpoint }, maxBytes: maxBodyBytes,
    imageFormats: ['png', 'jpeg'], minImageSide: 280, experimentalImages: true,
    imageOverhead(count) {
      if (count * referenceBytes > maxReferenceBytes) return failure('INPUT_TOO_LARGE', 'Too many image references.');
      return multipartEnvelopeBytes + count * multipartAssetBytes;
    },
    connect() {
      const { apiKey, fetch } = config;
      const key = typeof apiKey === 'function' ? apiKey() : apiKey;
      if (key && typeof key === 'object' && key.status === 'failed') return key;
      if (typeof key !== 'string' || !key.trim()) return failure('MISSING_CREDENTIAL', 'A TypeSafe API key is required for execution.');
      send = createJev(key.trim(), model, fetch);
    },
    prepare(definitions) {
      const questions: RequestBody['questions'] = {};
      for (const [key, definition] of Object.entries(definitions)) {
        const question = questionFor(definition);
        if ('error' in question) return question;
        questions[key] = question;
      }
      return (state) => {
        const body = { model, state, questions };
        return { body, async send(signal, timeoutMs) {
          const response = await send(body, signal, timeoutMs);
          if (response.status === 'success') {
            for (const [key, answer] of response.values) {
              const definition = definitions[key]!;
              if (definition.type === 'score' && typeof answer.value === 'number') answer.value += definition.scale.min;
            }
          }
          return response;
        } };
      };
    },
  };
}

function createJev(apiKey: string, model: string, transport: Transport = globalThis.fetch) {
  const client = new TypeSafeClient({
    apiKey, baseURL: origin, defaultModel: model, logLevel: 'off', compression: false,
    retry: { maxRetries: 0 },
    async fetch(url, init) {
      // A custom transport may ignore cancellation. Detach it without accepting late replies.
      const signal = init!.signal!;
      signal.throwIfAborted();
      const aborted = Promise.withResolvers<never>();
      const cancel = () => aborted.reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      try {
        return await Promise.race([transport(url, { ...init, redirect: 'error' }), aborted.promise]);
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    },
  });
  return async (body: RequestBody, signal: AbortSignal, timeout: number) => {
    let response: unknown;
    try {
      const hasImages = Object.values(body.state).some((value) => typeof value === 'object');
      const state = Object.fromEntries(Object.entries(body.state).map(([name, value]) =>
        [name, typeof value === 'object' ? image(value.data) : value]));
      response = await client.systemOne({ ...body, state }, {
        signal, timeout, ...(hasImages && { headers: { 'TypeSafe-Danger-Zone-Images': 'true' } }),
      });
    } catch (error) {
      return providerError(error);
    }
    return normalize(body, response);
  };
}
