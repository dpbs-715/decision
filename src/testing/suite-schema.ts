import { decisions } from '../core/types.ts';
import { itemsSchema, judgmentsSchema, validator } from './simulate.ts';
import type { TestSuite } from './suite.ts';

const text = { type: 'string', pattern: '\\S' };
const count = { type: 'integer', minimum: 0 };
const number = { type: 'number' };
const state = { enum: decisions };

function partial(properties: object) {
  return { type: 'object', minProperties: 1, additionalProperties: false, properties };
}

function named(values: object) {
  return { type: 'object', minProperties: 1, additionalProperties: values };
}

const outcome = {
  status: { enum: ['success', 'failed'] },
  error: partial({ code: text }),
};
const judgmentFields = {
  decision: {
    anyOf: [
      state,
      partial({ status: { enum: ['matched', 'uncertain', 'conflict', 'no_match'] }, label: text }),
      partial({ labels: named(state) }),
    ],
  },
  judgments: { ...judgmentsSchema, minProperties: 1 },
  rule_hits: { type: 'array', items: count },
  metrics: named(partial({
    status: { enum: ['available', 'unavailable'] }, value: number, coverage: number, denominator: number,
    missing: { type: 'array', items: { anyOf: [text, count] } },
  })),
};
const rows = {
  type: 'array', items: partial({ ...judgmentFields, id: text, index: count, rank: { type: 'integer', minimum: 1 } }),
};
const groups = partial(Object.fromEntries(decisions.map((key) => [key, rows])));

function caseSchema(input: 'judgments' | 'items', schema: object, assertions: object) {
  return {
    type: 'object', additionalProperties: false, required: ['name', input, 'expect'],
    properties: {
      name: text,
      tolerance: { type: 'number', minimum: 0 },
      [input]: schema,
      expect: partial({ ...outcome, ...assertions }),
    },
  };
}

export const validateSuite = validator.compile<TestSuite>({
  type: 'object', additionalProperties: false, required: ['cases'],
  properties: {
    cases: {
      type: 'array', minItems: 1,
      items: { oneOf: [
        caseSchema('judgments', judgmentsSchema, judgmentFields),
        caseSchema('items', itemsSchema, {
          items: rows, total: count, groups, completeness: { enum: ['complete', 'incomplete'] },
          single: partial({ matched: named(rows), uncertain: rows, conflict: rows, no_match: rows }),
          multiple: named(groups),
        }),
      ] },
    },
  },
});
