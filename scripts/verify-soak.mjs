import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { Client, replay } from '@decision-cli/decision';

// One client, one process, repeated runs. This is separate from the independent cold batch trials.
const seconds = Number(process.argv[2] ?? 60);
assert.ok(Number.isInteger(seconds) && seconds >= 10 && seconds <= 3600 && global.gc, 'Use pnpm verify:soak [10..3600 seconds].');
const batchSize = 1000;
const inputs = Array.from({ length: batchSize }, (_, i) => ({ id: `row-${i}`, text: `${i}`.padEnd(128, '.') }));
const options = { fields: ['text'], idField: 'id', allowFields: ['item.text'], concurrency: 8, retries: 0,
  deadlineMs: 30_000, order: 'input', mode: 'best-effort' };
const shared = new AbortController();
const client = new Client({ model: 'synthetic', provider: {
  name: 'fixture', models: ['synthetic'], capabilities: ['probability'],
  async execute({ state }) {
    const index = Number.parseInt(state.text, 10);
    if (index % 2 === 0) await setImmediate();
    return { status: 'success', answers: { q0: { value: index % 2 === 0 ? 1 : 0 } } };
  },
} });

async function run(signal, record, cancel) {
  let delivered = 0;
  const result = await client.check('Is this even?', inputs, {
    ...options, signal, record,
    async onItem(event) {
      assert.equal(event.index, delivered);
      assert.equal(event.id, inputs[delivered].id);
      assert.equal(event.judgments.probability, delivered % 2 === 0 ? 1 : 0);
      if (++delivered === 50 && cancel) cancel();
      if (delivered % 50 === 0) await setImmediate();
    },
  });
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  if (cancel) {
    assert.equal(result.status, 'cancelled');
    assert.equal(delivered, 50);
    const { succeeded, cancelled, not_started } = result.execution;
    assert.equal(succeeded + cancelled + not_started, batchSize);
    assert.ok(not_started > 0);
    const partial = replay(record, undefined, { allowPartial: true });
    assert.equal(partial.status, 'partial');
    assert.equal(partial.succeeded, succeeded);
    assert.equal(partial.missing.length, batchSize - succeeded);
  } else {
    assert.equal(result.status, 'success');
    assert.equal(result.succeeded, batchSize);
    assert.equal(delivered, batchSize);
    assert.equal(result.requests.length, batchSize);
    if (record) assert.deepEqual(replay(record).items, result.items);
  }
  if (record) rmSync(record);
}

const dir = mkdtempSync(join(tmpdir(), 'decision-soak-'));
try {
  const record = join(dir, 'round.jsonl');
  let rounds = 0;
  let cancellations = 0;
  const samples = [];
  const start = performance.now();
  let nextSample = start + 1000;
  do {
    await run(shared.signal, rounds % 10 === 0 ? record : undefined);
    if (++rounds % 10 === 0) {
      const controller = new AbortController();
      await run(controller.signal, record, () => controller.abort());
      cancellations++;
    }
    if (performance.now() >= nextSample) {
      await setImmediate();
      global.gc();
      samples.push(process.memoryUsage().heapUsed / 2 ** 20);
      nextSample += 1000;
    }
  } while (performance.now() - start < seconds * 1000);
  assert.ok(cancellations > 0 && samples.length >= 6);
  const median = (values) => values.toSorted((a, b) => a - b)[1];
  const initial = median(samples.slice(0, 3));
  const final = median(samples.slice(-3));
  const round = (n) => Math.round(n * 100) / 100;
  console.log(JSON.stringify({ seconds: round((performance.now() - start) / 1000), rounds, items: rounds * batchSize, cancellations,
    samples: samples.length, initialHeapMiB: round(initial), finalHeapMiB: round(final),
    peakRssMiB: round(process.resourceUsage().maxRSS / 1024) }));
  // A coarse regression budget for this fixed workload, not a proof of leak freedom.
  assert.ok(final - initial < 16, 'Retained heap grew by at least 16 MiB. Inspect a longer trial.');
} finally { rmSync(dir, { recursive: true, force: true }); }
