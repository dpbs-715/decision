import { failure, type Failure } from '../core/result.ts';
import type { AnswerTarget, BatchInput, JevQuestion, ProviderQuestion, ProviderRequest, RequestBody } from './contract.ts';

export function questionFor(judgment: ProviderQuestion): JevQuestion | Failure {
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

// Jev's default context windows, not the opt-in long-context extension. Count UTF-8
// JSON bytes as a conservative local token estimate, not as measured provider usage.
const questionBudget = 32_000;
const requestBudget = 64_000;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
interface Packed {
  body: RequestBody;
  definitions: ProviderRequest['questions'];
  answers: AnswerTarget[];
  count: number;
  estimatedTokens: number;
}

export function packJev(model: string, input: BatchInput): Packed[] | Failure {
  const { state, candidates, batchSize, tokenRateLimit } = input;
  const templates: { name: string; definition: ProviderQuestion; question: JevQuestion }[] = [];
  for (const { name, definition } of input.questions) {
    const question = questionFor(definition);
    if ('error' in question) return question;
    templates.push({ name, definition, question });
  }
  const budget = Math.min(requestBudget, tokenRateLimit ?? Infinity);
  const envelope = bytes({ model, state, questions: {} });
  function empty(): Packed {
    return { body: { model, state, questions: {} }, definitions: {}, answers: [], count: 0, estimatedTokens: envelope };
  }
  const result: Packed[] = [];
  let batch = empty();
  for (const candidate of candidates) {
    // Keep every judgment for one candidate in the same request, including the last short batch.
    const questions = templates.map(({ question, definition }) => ({ ...question, instructions: { question: definition.question, candidate } }));
    const lengths = questions.map(bytes);
    // Include the quoted key, colon and (except on the first entry) separator without reserializing the whole batch.
    function sizeAt(start: number) {
      let bytes = 0;
      for (const [i, length] of lengths.entries()) {
        const entry = length + `"q${start + i}":`.length;
        if (envelope + entry > questionBudget) return Infinity;
        bytes += entry + Number(start + i > 0);
      }
      return bytes;
    }
    let size = sizeAt(batch.answers.length);
    if (batch.count && (batch.count === batchSize || batch.estimatedTokens + size > budget)) {
      result.push(batch);
      batch = empty();
      size = sizeAt(0);
    }
    if (batch.estimatedTokens + size > budget) {
      return failure('INPUT_TOO_LARGE', 'One candidate and its questions exceed the estimated Jev context or token rate budget.');
    }
    batch.estimatedTokens += size;
    for (const [i, question] of questions.entries()) {
      const key = `q${batch.answers.length}`;
      const { name, definition } = templates[i]!;
      batch.body.questions[key] = question;
      batch.definitions[key] = definition;
      batch.answers.push({ key, name, offset: batch.count });
    }
    batch.count++;
  }
  if (batch.count) result.push(batch);
  return result;
}
