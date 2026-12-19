import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { Client, inputFingerprint, replay, scoreEvidence, type EvaluationDataset, type ImageInput, type Provider, type ProviderRequest, type Recipe } from '../src/sdk/index.ts';

const model = 'jev-1.16.0';
const recipe: Recipe = {
  schema_version: '1', name: 'review', version: '1',
  input: { context: { reference: 'image' }, item: { screenshot: 'image', title: 'string' } },
  judgments: {
    matches: { type: 'probability', question: 'Does the layout match?', state: { sample: 'context.reference', current: 'item.screenshot' } },
    titled: { type: 'probability', question: 'Does the title mention settings?', state: { title: 'item.title' } },
  },
};
const allowImages = ['context.reference', 'item.screenshot'];
const allowFields = [...allowImages, 'item.title'];
const opts = { allowFields, allowImages };
function square(color: number, size = 280) {
  const image = new PNG({ width: size, height: size });
  image.data.fill(color);
  return image;
}
const reference = PNG.sync.write(square(255));
const first = jpeg.encode(square(96)).data;
const second = PNG.sync.write(square(48));
const base64 = (bytes: Buffer) => ({ type: 'image', source: 'base64', data: bytes.toString('base64') } as const);
const dataUrl = (bytes: Buffer) => ({ type: 'image', source: 'data-url', data: `data:image/png;base64,${bytes.toString('base64')}` } as const);
const input = { context: { reference: dataUrl(reference) }, items: [
  { title: 'Settings', screenshot: base64(first) }, { title: 'Home', screenshot: { type: 'image', source: 'bytes', data: second } },
] };
function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'decision-images-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const bad = /data:image|iVBORw0KGgo|\/9j\/|private-file|Uint8Array|"data":/;

test('Jev sends isolated multipart assets and only opts in for image requests; preview and replay are image-free', async (t) => {
  const record = join(temp(t), 'record.jsonl');
  const sent: { state: Record<string, string>; parts: Record<string, Buffer>; flag: string | null }[] = [];
  let credentials = 0;
  const client = new Client({ model, apiKey: () => { credentials++; return 'synthetic-only'; }, fetch: async (_, init) => {
    const headers = new Headers(init!.headers);
    const flag = headers.get('TypeSafe-Danger-Zone-Images');
    const parts: Record<string, Buffer> = {};
    if (typeof init!.body === 'string') {
      sent.push({ state: JSON.parse(init!.body).state, parts, flag });
    } else {
      const form = await new Response(init!.body, { headers }).formData();
      const payload = JSON.parse(String(form.get('request')));
      for (const [key, reference] of Object.entries<string>(payload.state)) {
        const part = form.get(payload.assets[reference].part) as File;
        parts[key] = Buffer.from(await part.arrayBuffer());
      }
      sent.push({ state: payload.state, parts, flag });
    }
    return Response.json({ model, usage: { input_tokens: 10, output_tokens: 1 }, answers: { q0: { type: 'noul', noul: 0.8 } } });
  } });
  const preview = client.preview(recipe, input, opts);
  assert.equal(preview.status, 'success');
  assert.equal(preview.requests.length, 4);
  assert.equal(preview.experimental_images, true);
  assert.deepEqual(preview.requests[0]!.body.state.current, { type: 'image', format: 'jpeg', width: 280, height: 280, bytes: first.length });
  assert.doesNotMatch(JSON.stringify(preview), bad);
  assert.equal(credentials, 0);
  const result = await client.run(recipe, input, { ...opts, record });
  assert.equal(result.status, 'success');
  assert.equal(credentials, 1);
  assert.deepEqual(sent.map((row) => row.flag), ['true', null, 'true', null]);
  assert.deepEqual(sent.map((row) => row.parts), [{ sample: reference, current: first }, {}, { sample: reference, current: second }, {}]);
  assert.deepEqual(sent[1]!.state, { title: 'Settings' });
  assert.doesNotMatch(JSON.stringify(result) + readFileSync(record, 'utf8'), bad);
  assert.equal(replay(record).status, 'success');
  assert.equal(sent.length, 4);
});

test('image fields need both grants and an exact file approval before reading; URLs, symlinks and ordinary paths are not images', (t) => {
  const dir = temp(t);
  const path = join(dir, 'private-file.png');
  const link = join(dir, 'link.png');
  const client = new Client({ model });
  const value: ImageInput = { type: 'image', source: 'file', path };
  const args = { allowFields: ['item.image'], allowImages: ['item.image'], allowImageFiles: [path] };
  for (const request of [{ ...args, allowFields: [] }, { ...args, allowImages: [] }, { ...args, allowImageFiles: [] }]) {
    const result = client.previewCheck('Match?', value, request);
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, 'NOT_AUTHORIZED');
    assert.doesNotMatch(JSON.stringify(result), bad);
  }
  writeFileSync(path, reference);
  symlinkSync(path, link);
  const preview = client.previewCheck('Match?', value, args);
  assert.equal(preview.status, 'success');
  assert.doesNotMatch(JSON.stringify(preview), bad);
  const limited = new Client({ model, allowedFields: ['item.title'] });
  assert.equal(limited.previewCheck('Match?', value, args).status, 'failed');
  for (const location of [link, 'https://example.invalid/screen.png', 'file:///local.png', '//server/share', dir]) {
    assert.equal(client.previewCheck('Match?', { ...value, path: location }, { ...args, allowImageFiles: [location] }).status, 'failed');
  }
  assert.equal(client.preview(recipe, { ...input, context: { reference: path } }, { ...opts, allowImageFiles: [path] }).status, 'failed');
  const text = client.previewCheck('Read?', path, { allowFields: ['item.text'] });
  assert.equal(text.status, 'success');
  assert.equal(text.requests[0]!.body.state.text, path);
});

test('invalid last image fails the whole plan before credential resolution, recording or dispatch', async (t) => {
  const record = join(temp(t), 'run.jsonl');
  let credentials = 0;
  const client = new Client({ model, apiKey: () => { credentials++; return undefined; } });
  const invalid = [
    base64(Buffer.from('GIF89a')), base64(reference.subarray(0, 40)), base64(first.subarray(0, 80)), dataUrl(first),
    { ...base64(first), data: '!!!!' }, { ...base64(first), data: first.toString('base64') + '\n' },
    { ...base64(first), path: 'extra' }, { type: 'image', source: 'bytes', data: [1, 2, 3] },
    { type: 'image', source: 'url', data: 'https://example.invalid/image' }, base64(PNG.sync.write(square(1, 279))),
    { type: 'image', source: 'bytes', data: new Uint8Array(16 * 1024 * 1024 + 1) },
  ];
  for (const screenshot of invalid) {
    const result = await client.run(recipe, { context: input.context, items: [input.items[0]!, { title: 'B', screenshot }] }, { ...opts, record });
    assert.equal(result.status, 'failed');
    assert.match(result.error.code, /^(INVALID_IMAGE|INPUT_TOO_LARGE)$/);
    assert.doesNotMatch(JSON.stringify(result), bad);
  }
  assert.equal(credentials, 0);
  assert.equal(existsSync(record), false);
});

test('custom providers opt into formats, see only authorized bytes and never receive the source path', async (t) => {
  const path = join(temp(t), 'private-file');
  writeFileSync(path, reference);
  const calls: ProviderRequest[] = [];
  const provider: Provider = { name: 'local', models: ['demo'], capabilities: ['probability'], async execute(request) {
    calls.push(request);
    return { status: 'success', answers: { q0: { value: 1 } } };
  } };
  const check = (provider: Provider) => new Client({ model: 'demo', provider }).check('Same?',
    { screenshot: { type: 'image', source: 'file', path }, title: 'Hello' }, {
      fields: ['title'], imageFields: ['screenshot'], allowFields, allowImages, allowImageFiles: [path],
    });
  assert.equal((await check(provider)).status, 'failed');
  assert.equal((await check({ ...provider, imageFormats: ['jpeg'] })).status, 'failed');
  assert.equal((await check({ ...provider, imageFormats: ['png'], maxRequestBytes: 128 })).status, 'failed');
  assert.equal(calls.length, 0);
  assert.equal((await check({ ...provider, imageFormats: ['png'] })).status, 'success');
  const image = calls[0]!.state.screenshot;
  assert.ok(typeof image === 'object');
  assert.deepEqual(Buffer.from(image.data), reference);
  assert.equal('path' in image, false);
  assert.equal(calls[0]!.state.title, 'Hello');
});

test('encoded images cannot bypass the image grants by using text bindings, questions or return fields', () => {
  const client = new Client({ model });
  for (const text of [dataUrl(reference).data, base64(reference).data, base64(first).data]) {
    const request = { allowFields: ['item.text'] };
    for (const preview of [
      client.previewCheck('Match?', text, request),
      client.previewCheck(text, 'Plain text', request),
      client.previewCheck('Match?', { text: 'Plain text', photo: text }, { ...request, fields: ['text'], returnFields: ['photo'] }),
    ]) {
      assert.equal(preview.status, 'failed');
      assert.doesNotMatch(JSON.stringify(preview), bad);
    }
  }
});

test('image content cannot be smuggled into evidence as an object or case ID', async (t) => {
  const record = join(temp(t), 'record.jsonl');
  const client = new Client({ model });
  const id = dataUrl(reference).data;
  const items = [{ ...input.items[0], id }];
  const run = await client.run(recipe, { ...input, items }, { ...opts, idField: 'id', record });
  assert.equal(run.status, 'failed');
  assert.equal(run.error.code, 'INVALID_ID');
  const dataset: EvaluationDataset = { schema_version: '1', split: 'holdout', cases: [
    { id, items: [{ ...input.items[0], id: 'plain' }], context: input.context },
  ] };
  const evaluated = await client.runEvaluation(recipe, dataset, { ...opts, prediction: 'ranking', record });
  assert.equal(evaluated.status, 'failed');
  assert.equal(evaluated.error.code, 'INVALID_ID');
  assert.equal(existsSync(record), false);
});

test('evaluation fingerprints bind embedded image content, never a mutable file name', async (t) => {
  const record = join(temp(t), 'evaluation.jsonl');
  const data = (bytes: ArrayBuffer): EvaluationDataset => ({ schema_version: '1', split: 'holdout',
    cases: [{ id: 'case', context: input.context, items: [{ title: 'Settings', screenshot: { type: 'image', source: 'bytes', data: bytes } }],
      expected: { decision: 'accepted' } }],
  });
  const dataset = data(new Uint8Array(first).buffer);
  const changed = data(new Uint8Array(second).buffer);
  const identity = (source: EvaluationDataset) => inputFingerprint({ context: input.context, items: source.cases[0]!.items! });
  assert.notEqual(identity(dataset), identity(changed));
  const client = new Client({ model: 'demo', provider: { name: 'fixture', models: ['demo'], capabilities: ['probability'],
    imageFormats: ['png', 'jpeg'], async execute() { return { status: 'success', answers: { q0: { value: 0.9 } } }; } } });
  const review: Recipe = { ...recipe, decision: { mode: 'boolean', when: { matches: { accept: { gte: 0.7 } } } } };
  const result = await client.evaluate(review, dataset, { ...opts, record });
  assert.equal(result.status, 'success');
  assert.equal(result.score.metrics.accuracy!.value, 1);
  assert.deepEqual(scoreEvidence(record, [], { dataset }), result.score);
  assert.equal(scoreEvidence(record, [], { dataset: changed }).status, 'failed');
  assert.doesNotMatch(readFileSync(record, 'utf8'), bad);
  const files = { ...dataset, cases: [{ id: 'case', context: input.context, items: [{ title: 'x', screenshot: { type: 'image', source: 'file', path: 'example.png' } }] }] };
  assert.equal(client.previewEvaluation(review, files, opts).status, 'failed');
});

test('CLI image flags never expose pixels or local paths through JSON, table or text preview', (t) => {
  const dir = temp(t);
  const path = join(dir, 'private-file.png');
  writeFileSync(path, reference);
  const args = ['src/cli/index.ts', 'check', 'Is the panel visible?', '--model', model, '--preview', '--input', '-',
    '--allow-fields', 'item.panel', '--image-fields', 'panel', '--allow-images', 'item.panel'];
  for (const format of ['json', 'text', 'table']) {
    const result = spawnSync(process.execPath, [...args, '--format', format, '--allow-image-file', path], {
      encoding: 'utf8', env: { HOME: dir }, input: JSON.stringify({ panel: { type: 'image', source: 'file', path } }),
    });
    assert.equal(result.status, 0, result.stdout);
    assert.match(result.stdout, /png/);
    assert.doesNotMatch(result.stdout + result.stderr, bad);
  }
});
