import assert from 'node:assert/strict';
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { Client, replay, type StreamItem, type Transport } from '../src/sdk/index.ts';

const model = 'jev-1.16.0';
const question = 'Does the item describe a delay?';
const items = ['first', 'second', 'third', 'fourth'];
const opts = { allowFields: ['item.text'], concurrency: 2, mode: 'best-effort' } as const;
const answer = (noul = 0.9) => Response.json({ model, usage: { input_tokens: 1, output_tokens: 1 }, answers: { q0: { type: 'noul', noul } } });

function recordPath(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'decision-scheduling-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'evidence.jsonl');
}
function records(path: string) {
  return readFileSync(path, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
}
function client(fetch: Transport) {
  return new Client({ model, apiKey: 'fixture-key', fetch });
}
function controlled() {
  const gates = items.map(() => Promise.withResolvers<Response>());
  const started = items.map(() => Promise.withResolvers<void>());
  const calls: number[] = [];
  const signals: AbortSignal[] = [];
  const api = client(async (_, init) => {
    const index = items.indexOf(JSON.parse(String(init?.body)).state.text);
    calls.push(index);
    signals[index] = init!.signal!;
    started[index]!.resolve();
    return gates[index]!.promise;
  });
  return { api, calls, signals, start: (i: number) => started[i]!.promise,
    finish: (i: number, response = answer()) => gates[i]!.resolve(response) };
}

test('bounded concurrency streams completion order, restores input order and replays out-of-order evidence', async (t) => {
  const { api, start, finish, calls } = controlled();
  const record = recordPath(t);
  const events: StreamItem[] = [];
  const pending = api.check(question, items, { ...opts, record, onItem(event) { events.push(event); } });
  await start(1);
  assert.deepEqual(calls, [0, 1]);
  finish(1);
  await start(2);
  finish(2);
  await start(3);
  finish(3);
  await turn();
  finish(0);
  const result = await pending;
  assert.ok('items' in result);
  assert.deepEqual(events.map((event) => event.index), [1, 2, 3, 0]);
  assert.deepEqual(result.items.map((row) => row.index), [0, 1, 2, 3]);
  assert.deepEqual(records(record).slice(1, -1).map((row) => row.index), [1, 2, 3, 0]);
  const replayed = replay(record);
  assert.ok('items' in replayed, JSON.stringify(replayed));
  assert.deepEqual(replayed.items, result.items);
});

test('input order bounds the reorder window and waits for a slow sink', async () => {
  const { api, start, finish, calls } = controlled();
  const sink = Promise.withResolvers<void>();
  const writing = Promise.withResolvers<void>();
  const received: number[] = [];
  const pending = api.check(question, items, { ...opts, order: 'input', async onItem(event) {
    received.push(event.index);
    writing.resolve();
    await sink.promise;
  } });
  await start(1);
  finish(1);
  await turn();
  assert.deepEqual(calls, [0, 1]);
  assert.deepEqual(received, []);
  finish(0);
  await writing.promise;
  await turn();
  assert.deepEqual(calls, [0, 1]);
  assert.deepEqual(received, [0]);
  sink.resolve();
  await start(3);
  finish(3);
  finish(2);
  assert.equal((await pending).status, 'success');
  assert.deepEqual(received, [0, 1, 2, 3]);
});

test('invalid limits and streaming combinations fail before reading credentials', async () => {
  let credentials = 0;
  const api = new Client({ model, apiKey: () => { credentials++; return undefined; } });
  const onItem = () => {};
  for (const options of [{ concurrency: 0 }, { concurrency: 10000 }, { rateLimit: 0 }, { timeoutMs: Infinity },
    { deadlineMs: -1 }, { order: 'input' as const }, { mode: 'strict' as const, onItem }]) {
    const result = await api.check(question, items, { ...opts, ...options });
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, 'INVALID_ARGUMENTS');
  }
  const rank = await api.rank('query', items, { ...opts, onItem, allowFields: ['context.query', 'item.text'] });
  assert.equal(rank.status, 'failed');
  assert.equal(rank.error.code, 'INVALID_ARGUMENTS');
  const large = api.previewCheck(question, ['small', 'x'.repeat(32 * 1024 * 1024)], opts);
  assert.equal(large.status, 'failed');
  assert.equal(large.error.code, 'INPUT_TOO_LARGE');
  assert.equal(credentials, 0);
});

test('cancellation aborts running transports, preserves finished items, and ignores late replies', async (t) => {
  const { api, start, finish, calls, signals } = controlled();
  const record = recordPath(t);
  const controller = new AbortController();
  const events: number[] = [];
  const pending = api.check(question, items, { ...opts, signal: controller.signal, record, onItem: (event) => { events.push(event.index); } });
  await start(1);
  finish(1);
  await start(2);
  controller.abort(new Error('private reason'));
  const result = await pending;
  assert.equal(result.status, 'cancelled');
  assert.deepEqual(calls, [0, 1, 2]);
  assert.ok(signals[0]!.aborted && signals[2]!.aborted);
  assert.deepEqual(result.completed.map((row) => row.index), [1]);
  assert.doesNotMatch(JSON.stringify(result), /private reason/);
  const lines = records(record);
  assert.equal(lines.at(-1).status, 'cancelled');
  assert.deepEqual(lines.slice(1, -1).sort((a,b) => a.index - b.index).map((row) => row.status),
    ['cancelled', 'success', 'cancelled', 'not_started']);
  assert.equal(replay(record).status, 'failed');
  const partial = replay(record, undefined, { allowPartial: true });
  assert.equal(partial.status, 'partial');
  assert.ok('items' in partial);
  assert.equal(partial.total, 4);
  assert.equal(partial.succeeded, 1);
  assert.deepEqual(partial.items.map((row) => row.index), [1]);
  const cli = spawnSync(process.execPath, ['src/cli/index.ts', 'replay', record, '--allow-partial'], { encoding: 'utf8', env: {} });
  assert.equal(cli.status, 3, cli.stderr || cli.stdout);
  assert.deepEqual(JSON.parse(cli.stdout), partial);
  finish(0);
  finish(2);
  await turn();
  assert.deepEqual(events, [1]);
  assert.deepEqual(records(record), lines);
  writeFileSync(record, lines.slice(0, -1).map((line) => JSON.stringify(line)).join('\n') + '\n');
  assert.equal(replay(record, undefined, { allowPartial: true }).status, 'failed');
});

test('already aborted work does not read credentials or create evidence', async (t) => {
  const record = recordPath(t);
  const api = new Client({ model, apiKey() { throw new Error('must not read credentials'); } });
  const result = await api.check(question, items, { ...opts, record, signal: AbortSignal.abort() });
  assert.equal(result.status, 'cancelled');
  assert.throws(() => readFileSync(record), { code: 'ENOENT' });
});

test('a single attempt timeout is not retried and does not invalidate other best-effort items', async () => {
  let calls = 0;
  const api = client(async () => ++calls === 1 ? new Promise<Response>(() => {}) : answer());
  const result = await api.check(question, items.slice(0, 2), { ...opts, timeoutMs: 40 });
  assert.equal(result.status, 'partial');
  assert.equal(result.failures[0]!.code, 'REQUEST_TIMEOUT');
  assert.equal(calls, 2);
  assert.ok('items' in result);
  assert.equal(result.items[0]!.index, 1);
});

test('the total deadline includes rate-limit waits, backoff and an unresponsive transport', async () => {
  for (const scenario of ['queue', 'retry', 'transport']) {
    let calls = 0;
    const api = client(async () => {
      calls++;
      if (scenario === 'queue') return answer();
      if (scenario === 'retry') return new Response(null, { status: 429, headers: { 'Retry-After': '1' } });
      return new Promise<Response>(() => {});
    });
    const result = await api.check(question, items, { ...opts, concurrency: 1, rateLimit: 1, deadlineMs: 80 });
    assert.equal(result.status, 'timed_out', scenario);
    assert.equal(result.error.code, 'DEADLINE_EXCEEDED');
    assert.equal(calls, 1);
    assert.equal(result.completed.length, scenario === 'queue' ? 1 : 0);
  }
});

test('a failed evidence flush stops pending peers and further scheduling without publishing a decision', async (t) => {
  const record = recordPath(t);
  const write = fs.writeFileSync;
  const fault = t.mock.method(fs, 'writeFileSync', (...[file, data, options]: Parameters<typeof write>) => {
    if (typeof file === 'number' && String(data).includes('"type":"item"')) {
      throw Object.assign(new Error('private disk failure'), { code: 'ENOSPC' });
    }
    return write(file, data, options);
  });
  syncBuiltinESMExports();
  t.after(() => { fault.mock.restore(); syncBuiltinESMExports(); });
  const { api, start, finish, signals, calls } = controlled();
  const rows = items.map((text, i) => ({ id: i === 0 ? 'x'.repeat(65536) : String(i), text }));
  const pending = api.check(question, rows, { ...opts, record, fields: ['text'], idField: 'id' });
  await start(1);
  finish(0);
  const result = await pending;
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'RECORD_FAILED');
  assert.equal(result.completed?.length, 1);
  assert.ok(!('items' in result));
  assert.ok(signals[1]?.aborted);
  assert.deepEqual(calls, [0, 1]);
  assert.equal(replay(record, undefined, { allowPartial: true }).status, 'failed');
  assert.doesNotMatch(JSON.stringify(result), /private disk failure/);
});

test('rate limits cover retries; abort interrupts a blocked output consumer', async () => {
  const controller = new AbortController();
  let calls = 0;
  const api = client(async () => ++calls === 1 ? new Response('', { status: 429 }) : answer());
  const pending = api.check(question, items, {
    ...opts, concurrency: 1, signal: controller.signal, rateLimit: 1, deadlineMs: 650,
  });
  const expired = await pending;
  assert.equal(expired.status, 'timed_out');
  assert.equal(calls, 1);
  const blocked = Promise.withResolvers<void>();
  const running = api.check(question, items, { ...opts, signal: controller.signal, onItem: () => {
    blocked.resolve();
    return new Promise<void>(() => {});
  } });
  await blocked.promise;
  controller.abort();
  const cancelled = await running;
  assert.equal(cancelled.status, 'cancelled');
  assert.ok(calls <= 3);
});

test('strict failure stops peers before starting another item; output errors also stop scheduling', async () => {
  const { api, start, finish, signals, calls } = controlled();
  const pending = api.check(question, items, { ...opts, mode: 'strict' });
  await start(1);
  finish(1, new Response('', { status: 500 }));
  const result = await pending;
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'EXECUTION_UNKNOWN');
  assert.ok(signals[0]?.aborted);
  assert.deepEqual(calls, [0, 1]);
  assert.ok(!('items' in result));
  let count = 0;
  const error = await client(async () => { count++; return answer(); }).check(question, items, {
    ...opts, concurrency: 1, onItem: async () => { throw new Error('private output error'); },
  });
  assert.equal(error.status, 'failed');
  assert.equal(error.error.code, 'OUTPUT_FAILED');
  assert.equal(count, 1);
  assert.doesNotMatch(JSON.stringify(error), /private output error/);
});
