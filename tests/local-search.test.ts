import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '../src/sdk/index.ts';
import { exactSearch, search } from '../examples/knowledge-search/local.ts';
import input from '../examples/knowledge-search/input.json' with { type: 'json' };

test('caller-side exact search works independently without a tool or model', async () => {
  assert.deepEqual(exactSearch('atomic stock updates', input.items), ['stock']);
  const result = await search('atomic stock updates', input.items);
  assert.deepEqual(result.exact, ['stock']);
  assert.equal(result.semantic.status, 'unavailable');
});

test('an optional tool exception leaves the local result usable and does not echo private details', async () => {
  const result = await search('Atomic stock', input.items, { rank: async () => { throw new Error('private-debug-data'); } });
  assert.deepEqual(result.exact, ['stock']);
  assert.equal(result.semantic.status, 'unavailable');
  assert.doesNotMatch(JSON.stringify(result), /private-debug-data/);
});

test('model failure preserves local matches and is not reported as an empty semantic match', async () => {
  let calls = 0;
  const client = new Client({ model: 'jev-1.16.0', apiKey: 'fixture-key', fetch: async () => {
    calls++;
    throw new Error('lost response');
  } });
  const result = await search('Git branches', input.items, client);
  assert.deepEqual(result.exact, ['branches']);
  assert.equal(result.semantic.status, 'failed');
  assert.equal(result.semantic.error.code, 'EXECUTION_UNKNOWN');
  assert.equal(calls, 1);
});
