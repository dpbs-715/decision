import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const items = 10_000;
const concurrency = 8;
const trials = 5;
const oldSpaceMiB = 256;

async function measure(dir) {
  const { Client, replay } = await import('@decision-cli/decision');
  const record = join(dir, 'batch.jsonl');
  let requests = 0;
  let delivered = 0;
  const client = new Client({ model: 'synthetic', provider: {
    name: 'fixture', models: ['synthetic'], capabilities: ['probability'],
    async execute({ state }) {
      requests++;
      if (state.text.startsWith('yes:')) await setImmediate();
      return { status: 'success', answers: { q0: { value: state.text.startsWith('yes:') ? 0.9 : 0.1 } } };
    },
  } });
  const input = Array.from({ length: items }, (_, i) => ({
    id: `row-${i}`, text: `${i % 2 === 0 ? 'yes' : 'no'}:${i}`.padEnd(128, '.'),
  }));
  const start = performance.now();
  const result = await client.check('Is the answer affirmative?', input, {
    fields: ['text'], idField: 'id', allowFields: ['item.text'], threshold: 0.5,
    concurrency, record, mode: 'best-effort', order: 'input',
    onItem(event) {
      assert.equal(event.status, 'success');
      assert.equal(event.index, delivered);
      assert.equal(event.id, `row-${delivered}`);
      assert.equal(event.decision, delivered % 2 === 0 ? 'accepted' : 'rejected');
      delivered++;
    },
  });
  const written = performance.now();
  assert.equal(result.status, 'success');
  assert.equal(result.succeeded, items);
  assert.equal(result.total, items);
  assert.equal(result.failures.length + result.cancelled + result.not_started, 0);
  assert.equal(result.requests.length, items);
  assert.equal(result.requests.reduce((sum, row) => sum + row.attempts, 0), items);
  assert.equal(delivered, items);
  const beforeReplay = performance.now();
  const restored = replay(record);
  const end = performance.now();
  assert.equal(requests, items);
  assert.equal(restored.status, 'success');
  assert.equal(restored.total, items);
  for (const report of [result, restored]) {
    assert.equal(report.groups.uncertain.length, 0);
    for (const [offset, group] of [report.groups.accepted, report.groups.rejected].entries()) {
      assert.equal(group.length, items / 2);
      for (const [index, row] of group.entries()) {
        assert.equal(row.index, index * 2 + offset);
        assert.equal(row.id, `row-${row.index}`);
        assert.equal(row.judgments.probability, offset === 0 ? 0.9 : 0.1);
      }
    }
  }
  return { runMs: written - start, replayMs: end - beforeReplay, bytes: statSync(record).size,
    peakRssMiB: process.resourceUsage().maxRSS / 1024 };
}

if (process.argv[2] === '--trial') {
  const dir = mkdtempSync(join(tmpdir(), 'decision-batch-'));
  try { console.log(JSON.stringify(await measure(dir))); }
  finally { rmSync(dir, { recursive: true, force: true }); }
} else {
  const samples = [];
  for (let i = 0; i < trials; i++) {
    const child = spawnSync(process.execPath, [`--max-old-space-size=${oldSpaceMiB}`, fileURLToPath(import.meta.url), '--trial'],
      { encoding: 'utf8', timeout: 90_000, env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR,
      } });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr || `Trial stopped: ${child.signal}`);
    assert.equal(child.stderr, '', 'Unexpected diagnostics in batch run');
    samples.push(JSON.parse(child.stdout));
  }
  function summary(field) {
    const values = samples.map((sample) => sample[field]).sort((a, b) => a - b);
    assert.ok(values.every((n) => Number.isFinite(n) && n > 0));
    return { median: values[Math.floor(trials / 2)], min: values[0], max: values.at(-1) };
  }
  console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, trials, items,
    concurrency, oldSpaceMiB, runMs: summary('runMs'), replayMs: summary('replayMs'),
    peakRssMiB: summary('peakRssMiB'), evidenceBytes: summary('bytes') }, null, 2));
}
