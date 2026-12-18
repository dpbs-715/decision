import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { authCommand, profileCommand } from '../src/cli/settings.ts';
import { Client } from '../src/sdk/index.ts';

// The test process never loads a native credential store or persists a mock secret.
const fake = `
const entries = new Map();
const operations = [];
module.exports = {
  entries, operations, mock: true,
  Entry: class {
    constructor(service, account, options) {
      if (service !== 'decision:typesafe:https://api.typesafe.ai/v1/systemone' ||
          options.linux.store !== 'secret-service') throw Error('unexpected service or backend');
      this.name = account;
    }
    getPassword() { operations.push('get'); return entries.get(this.name) ?? null; }
    setPassword(value) { operations.push('set'); entries.set(this.name, value); }
    deleteCredential() { operations.push('delete'); return entries.delete(this.name); }
  }
};`;
registerHooks({
  resolve(name, context, next) {
    return name === '@napi-rs/keyring' ? { url: 'mock:keyring', shortCircuit: true } : next(name, context);
  },
  load(url, context, next) {
    return url === 'mock:keyring' ? { shortCircuit: true, format: 'commonjs', source: fake } : next(url, context);
  },
});
const store = createRequire(import.meta.url)('@napi-rs/keyring');
assert.equal(store.mock, true);

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'decision-vault-'));
  const root = join(home, '.decision');
  const env = new Map(['HOME', 'USERPROFILE', 'TYPESAFE_API_KEY'].map((key) => [key, process.env[key]]));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.TYPESAFE_API_KEY = 'synthetic-first';
  assert.equal(homedir(), home);
  store.entries.clear();
  store.operations.length = 0;
  t.after(() => {
    for (const [key, value] of env) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  return root;
}

test('credentials stay in the OS store and a profile resolves only its selected alias at execution', async (t) => {
  const root = fixture(t);
  const model = 'jev-1.16.0';
  assert.equal((await authCommand(['add', 'work', '--from-env'])).status, 'success');
  assert.equal(store.entries.get('work'), 'synthetic-first');
  assert.equal((await authCommand(['add', 'work', '--from-env'])).status, 'failed');
  assert.equal(profileCommand(['add', 'daily', '--model', model, '--auth', 'work']).status, 'success');
  assert.equal(profileCommand(['use', 'daily']).status, 'success');
  const operations = store.operations.length;
  assert.deepEqual(await authCommand(['list']), { status: 'success', credentials: [{ name: 'work', store: 'system' }] });
  const loaded = Client.fromProfile();
  assert.equal(loaded.status, 'success');
  assert.doesNotMatch(JSON.stringify(loaded), /synthetic-/);
  const { client } = loaded;
  const opts = { allowFields: ['item.text'] };
  assert.equal(client.previewCheck('Is this slow?', 'slow response', opts).status, 'success');
  const denied = await client.check('Is this slow?', 'slow response');
  assert.equal(denied.status, 'failed');
  assert.equal(denied.error.code, 'NOT_AUTHORIZED');
  assert.equal(store.operations.length, operations);
  const inUse = await authCommand(['remove', 'work']);
  assert.equal(inUse.status, 'failed');
  assert.equal(inUse.error.code, 'CREDENTIAL_IN_USE');
  process.env.TYPESAFE_API_KEY = 'synthetic-next';
  assert.equal((await authCommand(['update', 'work', '--from-env'])).status, 'success');
  process.env.TYPESAFE_API_KEY = 'synthetic-unrelated';
  const headers: (string | null)[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    headers.push(new Headers(init?.headers).get('authorization'));
    return Response.json({ model, usage: { input_tokens: 3, output_tokens: 1 }, answers: { q0: { type: 'noul', noul: 0.9 } } });
  });
  assert.equal((await client.check('Is this slow?', 'slow response', opts)).status, 'success');
  assert.deepEqual(headers, ['Bearer synthetic-next']);
  assert.equal(profileCommand(['update', 'daily', '--auth', 'env']).status, 'success');
  assert.equal((await authCommand(['remove', 'work'])).status, 'success');
  assert.equal(store.entries.size, 0);
  const missing = await client.check('Is this slow?', 'slow response', opts);
  assert.equal(missing.status, 'failed');
  assert.equal(missing.error.code, 'MISSING_CREDENTIAL');
  assert.equal(headers.length, 1);
  for (const name of readdirSync(root)) assert.doesNotMatch(readFileSync(join(root, name), 'utf8'), /synthetic-/);
});

test('importing env-file is explicit and leaves the original alone; no implicit account selection', async (t) => {
  const root = fixture(t);
  const noDefault = Client.fromProfile();
  assert.equal(noDefault.status, 'failed');
  assert.equal(noDefault.error.code, 'PROFILE_REQUIRED');
  assert.ok(!existsSync(root));
  assert.equal(profileCommand(['add', 'work', '--model', 'jev-latest', '--auth', 'work']).status, 'failed');
  const file = join(root, '.env');
  const content = 'TYPESAFE_API_KEY=synthetic-import\nTYPESAFE_BASE_URL=https://example.invalid\n';
  writeFileSync(file, content, { mode: 0o600 });
  const result = await authCommand(['add', 'work', '--from-env-file']);
  assert.equal(result.status, 'success');
  assert.doesNotMatch(JSON.stringify(result), /synthetic-/);
  assert.equal(store.entries.get('work'), 'synthetic-import');
  assert.equal(readFileSync(file, 'utf8'), content);
  assert.equal(Client.fromProfile().status, 'failed');
  assert.equal((await authCommand(['update', 'unknown', '--from-env'])).status, 'failed');
  assert.equal((await authCommand(['add', 'env', '--from-env'])).status, 'failed');
  assert.equal((await authCommand(['remove', 'env-file'])).status, 'failed');
});

test('a failed metadata replacement keeps the old default and reports committed secure changes accurately', async (t) => {
  const root = fixture(t);
  profileCommand(['add', 'first', '--model', 'jev-latest']);
  profileCommand(['add', 'second', '--model', 'jev-preview']);
  profileCommand(['use', 'first']);
  const before = readFileSync(join(root, 'profiles.json'), 'utf8');
  const rename = t.mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('private disk diagnostic'), { code: 'ENOSPC' });
  });
  syncBuiltinESMExports();
  try {
    const update = profileCommand(['use', 'second']);
    assert.equal(update.status, 'failed');
    assert.equal(update.error.code, 'CONFIG_WRITE_FAILED');
    assert.equal(readFileSync(join(root, 'profiles.json'), 'utf8'), before);
    const saved = await authCommand(['add', 'work', '--from-env']);
    assert.equal(saved.status, 'failed');
    assert.equal(saved.error.code, 'CREDENTIAL_INDEX_FAILED');
    assert.equal(store.entries.get('work'), 'synthetic-first');
    assert.doesNotMatch(JSON.stringify(saved), /synthetic-first|private disk diagnostic/);
    assert.deepEqual(readdirSync(root), ['profiles.json']);
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal((await authCommand(['add', 'work', '--from-env'])).status, 'failed');
  assert.equal((await authCommand(['update', 'work', '--from-env'])).status, 'success');
  assert.deepEqual(await authCommand(['list']), { status: 'success', credentials: [{ name: 'work', store: 'system' }] });
});

test('a concurrent writer or broken metadata cannot change a credential or overwrite a profile', async (t) => {
  const root = fixture(t);
  assert.equal(profileCommand(['add', 'daily', '--model', 'jev-preview']).status, 'success');
  const path = join(root, 'profiles.json');
  const before = readFileSync(path, 'utf8');
  const lock = join(root, '.settings.lock');
  writeFileSync(lock, '');
  const result = await authCommand(['add', 'work', '--from-env']);
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'CONFIG_BUSY');
  assert.equal(profileCommand(['update', 'daily', '--model', 'jev-latest']).status, 'failed');
  assert.equal(readFileSync(path, 'utf8'), before);
  assert.ok(existsSync(lock));
  rmSync(lock);
  writeFileSync(join(root, 'auth.json'), '{invalid');
  assert.equal((await authCommand(['add', 'work', '--from-env'])).status, 'failed');
  assert.equal(store.operations.length, 0);
  assert.equal(readFileSync(path, 'utf8'), before);
});
