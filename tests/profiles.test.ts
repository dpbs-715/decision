import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';

const model = 'jev-1.16.0';
const cli = resolve('src/cli/index.ts');
const check = ['check', 'Is the response slow?', '--input', '-', '--allow-fields', 'item.text'];
const synthetic = 'synthetic-only-token';

// Keep the OS store and network out of process tests, including negative cases.
const preload = `
import { registerHooks } from 'node:module';
registerHooks({resolve(specifier, context, next) {
  if (specifier === '@napi-rs/keyring') throw new Error('private-store-error');
  return next(specifier, context);
}});
globalThis.fetch = async (url, init) => {
  if (url !== 'https://api.typesafe.ai/v1/systemone' || init.redirect !== 'error' ||
      new Headers(init.headers).get('authorization') !== 'Bearer synthetic-only-token') {
    throw new Error('unexpected credential or target');
  }
  return Response.json({ model: 'jev-1.16.0', usage: { input_tokens: 2, output_tokens: 1 }, answers: {q0:{type:'noul',noul:0.8}} });
};`;

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'decision-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, 'untrusted');
  const root = join(home, '.decision');
  mkdirSync(join(cwd, '.decision'), { recursive: true });
  const file = (name: string) => join(root, name);
  function invoke(args: string[], status = 0, env: Record<string, string> = {}, input = '"slow search"') {
    const child = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, cli, ...args], {
      env: { HOME: home, USERPROFILE: home, ...env }, cwd, input, timeout: 5000, encoding: 'utf8',
    });
    assert.ifError(child.error);
    assert.doesNotMatch(child.stdout + child.stderr, /synthetic-only-token|private-store-error|private-invalid-config|unrelated-secret/);
    assert.equal(child.status, status, child.stderr || child.stdout);
    assert.equal(child.stderr, '');
    return JSON.parse(child.stdout);
  }
  return { invoke, file, root, cwd };
}

test('profiles are explicit, atomic, user-scoped, and never selected from available keys', (t) => {
  const { root, file, invoke } = fixture(t);
  assert.deepEqual(invoke(['profile', 'list']).profiles, []);
  assert.equal(existsSync(root), false);
  assert.equal(invoke([...check, '--preview'], 2, { TYPESAFE_API_KEY: synthetic }).error.code, 'PROFILE_REQUIRED');
  assert.equal(invoke(['profile', 'add', 'work', '--model', model, '--auth', 'env-file']).profile.auth, 'env-file');
  assert.equal(invoke(['profile', 'current']).profile, null);
  assert.equal(invoke(['profile', 'add', 'work', '--model', model], 2).error.code, 'PROFILE_EXISTS');
  assert.equal(invoke(['profile', 'add', 'test', '--model', 'jev-latest']).profile.auth, 'env');
  assert.equal(invoke(['profile', 'use', 'work']).profile.name, 'work');
  assert.equal(invoke(['profile', 'current']).profile.model, model);
  assert.equal(invoke([...check, '--preview']).target.model, model);
  assert.equal(invoke([...check, '--profile', 'test', '--preview']).target.model, 'jev-latest');
  assert.equal(invoke([...check, '--model', 'jev-preview', '--preview']).target.model, 'jev-preview');
  assert.equal(invoke([...check, '--profile', 'absent', '--preview'], 2).error.code, 'PROFILE_NOT_FOUND');
  assert.equal(invoke(['profile', 'update', 'work', '--model', 'jev-1.14.0']).profile.auth, 'env-file');
  assert.equal(invoke(['profile', 'show', 'work']).profile.model, 'jev-1.14.0');
  assert.equal(invoke(['profile', 'use', 'test']).profile.name, 'test');
  assert.equal(invoke(['profile', 'remove', 'test']).status, 'success');
  assert.equal(invoke(['profile', 'current']).profile, null);
  assert.deepEqual(readdirSync(root), ['profiles.json']);
  if (process.platform !== 'win32') assert.equal(statSync(file('profiles.json')).mode & 0o777, 0o600);
});

test('an explicit env-file source reads only the user file, only for execution, and never falls back', (t) => {
  const { file, cwd, invoke } = fixture(t);
  invoke(['profile', 'add', 'personal', '--model', model, '--auth', 'env-file']);
  invoke(['profile', 'use', 'personal']);
  const env = { TYPESAFE_API_KEY: 'unrelated-secret', TYPESAFE_BASE_URL: 'https://example.invalid' };
  writeFileSync(join(cwd, '.decision', 'profiles.json'), JSON.stringify({ personal: { model: 'jev-latest', auth: 'env' } }));
  writeFileSync(join(cwd, '.env'), 'TYPESAFE_API_KEY=unrelated-secret');
  assert.equal(invoke([...check, '--preview'], 0, env).target.model, model);
  assert.equal(invoke([...check, '--execute'], 4, { TYPESAFE_API_KEY: synthetic }).error.code, 'MISSING_CREDENTIAL');
  writeFileSync(file('.env'), `TYPESAFE_API_KEY="${synthetic}"\nNODE_OPTIONS=--not-an-option\n`, { mode: 0o600 });
  assert.equal(invoke([...check, '--execute'], 0, env).items[0].judgments.probability, 0.8);
  assert.equal(invoke([...check, '--model', model, '--auth', 'env-file', '--execute']).status, 'success');
  assert.equal(invoke([...check, '--model', model, '--execute'], 4).error.code, 'MISSING_CREDENTIAL');
  if (process.platform !== 'win32') {
    chmodSync(file('.env'), 0o644);
    assert.equal(invoke([...check, '--execute'], 4, env).error.code, 'UNSAFE_CREDENTIAL_FILE');
    assert.equal(invoke([...check, '--preview']).status, 'success');
    assert.equal(invoke(['check', 'Q?', '--input', '-', '--execute'], 4).error.code, 'NOT_AUTHORIZED');
  }
  assert.doesNotMatch(readFileSync(file('profiles.json'), 'utf8'), /synthetic-only-token|unrelated-secret/);
});

test('global and profile ceilings only narrow per-call grants, including explicit model selection', (t) => {
  const { file, invoke, cwd } = fixture(t);
  invoke(['profile', 'add', 'limited', '--model', model, '--limit-fields', 'item.text']);
  writeFileSync(file('permissions.json'), JSON.stringify({ allowedFields: ['item.title'] }));
  writeFileSync(join(cwd, '.decision', 'permissions.json'), JSON.stringify({ allowedFields: ['item.text'] }));
  for (const selector of [['--profile', 'limited'], ['--model', model]]) {
    assert.equal(invoke([...check, ...selector, '--execute'], 4, { TYPESAFE_API_KEY: synthetic }).error.code, 'NOT_AUTHORIZED');
  }
  const title = ['check', 'Q?', '--profile', 'limited', '--fields', 'title', '--allow-fields', 'item.title', '--input', '-', '--preview'];
  assert.equal(invoke(title, 4, {}, '{"title":"unrelated-secret"}').error.code, 'NOT_AUTHORIZED');
  writeFileSync(file('permissions.json'), JSON.stringify({ allowedFields: ['item.title', 'item.text'] }));
  assert.equal(invoke([...check, '--profile', 'limited', '--preview']).status, 'success');
  writeFileSync(file('permissions.json'), '{"allowedFields":"all"}');
  assert.equal(invoke([...check, '--model', model, '--preview'], 2).error.code, 'INVALID_CONFIG');
});

test('legacy model-only profiles still work; invalid entries cannot leak or get rewritten', (t) => {
  const { root, file, invoke } = fixture(t);
  mkdirSync(root);
  writeFileSync(file('profiles.json'), JSON.stringify({ work: { model } }));
  assert.equal(invoke([...check, '--execute', '--profile', 'work'], 0, { TYPESAFE_API_KEY: synthetic }).status, 'success');
  for (const text of [JSON.stringify({ work: { model, apiKey: 'private-invalid-config' } }),
    `{"work":{"model":"${model}"},"work":{"model":"jev-preview"}}`, '{invalid']) {
    writeFileSync(file('profiles.json'), text);
    for (const args of [['profile', 'list'], ['profile', 'show', 'work'], ['profile', 'add', 'other', '--model', model]]) {
      assert.equal(invoke(args, 2).status, 'failed');
    }
    assert.equal(readFileSync(file('profiles.json'), 'utf8'), text);
  }
});

test('a locked or unavailable system store never falls back to environment values or writes plaintext', (t) => {
  const { root, file, invoke } = fixture(t);
  const env = { TYPESAFE_API_KEY: synthetic };
  assert.equal(invoke(['auth', 'add', 'work', '--stdin'], 4, env, synthetic).error.code, 'SECURE_STORE_UNAVAILABLE');
  assert.equal(invoke(['auth', 'add', 'work', '--key', synthetic], 2, env).error.code, 'INVALID_ARGUMENTS');
  assert.equal(invoke(['auth', 'add', 'work'], 2, env).error.code, 'SECRET_INPUT_REQUIRED');
  assert.deepEqual(invoke(['auth', 'list']).credentials, []);
  writeFileSync(file('profiles.json'), JSON.stringify({ work: { model, auth: 'work' } }));
  assert.equal(invoke([...check, '--profile', 'work', '--preview'], 0, env).status, 'success');
  assert.equal(invoke([...check, '--profile', 'work', '--execute'], 4, env).error.code, 'SECURE_STORE_UNAVAILABLE');
  for (const name of readdirSync(root)) assert.doesNotMatch(readFileSync(file(name), 'utf8'), /synthetic-only-token/);
});
