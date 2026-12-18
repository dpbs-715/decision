import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test, type TestContext } from 'node:test';

const cli = resolve('src/cli/index.ts');
const model = 'jev-1.16.0';
const definition = {
  schema_version: '1', name: 'delay', version: '1', input: { item: { title: 'string' } },
  judgments: { slow: { type: 'probability', question: 'Does the report mention a delay?', state: { title: 'item.title' } } },
  decision: { mode: 'boolean', when: { slow: { accept: { gte: 0.7 } } } },
};
const suite = { cases: [{ name: 'Boundary', judgments: { slow: 0.7 }, expect: { decision: 'accepted' } }] };
const preview = ['--model', model, '--preview', '--allow-fields', 'item.title', '--input', '-'];
const input = JSON.stringify({ items: [{ title: 'Slow response', path: 'private-path' }] });

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'decision-registry-')));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const home = join(root, 'home');
  const project = join(home, 'checkout');
  const sub = join(project, 'src', 'sub');
  const source = join(project, 'definitions');
  const file = join(source, 'recipe.json');
  const config = join(project, '.decision');
  const global = join(home, '.decision');
  mkdirSync(source, { recursive: true });
  mkdirSync(sub, { recursive: true });
  mkdirSync(config);
  writeFileSync(file, JSON.stringify(definition));
  writeFileSync(join(source, 'tests.json'), JSON.stringify(suite));
  function invoke(args: string[], status = 0, cwd = project, stdin = input) {
    const child = spawnSync(process.execPath, [cli, ...args], {
      cwd, env: { HOME: home, USERPROFILE: home }, input: stdin, encoding: 'utf8', timeout: 5000,
    });
    assert.ifError(child.error);
    assert.doesNotMatch(child.stdout + child.stderr, /private-path|private-key|unrelated-secret/);
    assert.equal(child.status, status, `${args.join(' ')}: ${child.stdout} ${child.stderr}`);
    assert.equal(child.stderr, '');
    return JSON.parse(child.stdout);
  }
  return { home, project, sub, source, file, config, global, invoke };
}

test('project links follow the exact entry, resolve from nested paths, and never delete the source', (t) => {
  const { project, sub, file, config, source, invoke } = fixture(t);
  const added = invoke(['recipe', 'add', './definitions']);
  assert.equal(added.name, 'delay');
  assert.equal(added.mode, 'link');
  assert.equal(added.scope, 'project');
  assert.doesNotMatch(readFileSync(join(config, 'recipes.json'), 'utf8'), /decision-registry-|Does the report/);
  assert.equal(invoke(['recipe', 'add', './definitions'], 2).error.code, 'RECIPE_EXISTS');
  assert.equal(invoke(['test', 'delay'], 0, sub).passed, 1);
  const plan = invoke(['run', 'project:delay', ...preview], 0, sub);
  assert.deepEqual(plan.requests[0].body.state, { title: 'Slow response' });
  const changed = { ...definition, version: '2', decision: { mode: 'boolean', when: { slow: { accept: { gte: 0.9 } } } } };
  writeFileSync(file, JSON.stringify(changed));
  const shown = invoke(['recipe', 'show', 'delay'], 0, sub);
  assert.equal(shown.version, '2');
  assert.notEqual(shown.fingerprint, added.fingerprint);
  assert.deepEqual(shown.recipe, changed);
  const simulation = invoke(['simulate', 'delay', '--input', '-'], 0, sub, '{"judgments":{"slow":0.8}}');
  assert.equal(simulation.groups.rejected.length, 1);
  writeFileSync(join(source, 'tests.json'), 'invalid');
  assert.equal(invoke(['run', 'delay', ...preview]).status, 'success');
  renameSync(file, join(source, 'recipe.yaml'));
  assert.equal(invoke(['recipe', 'show', 'delay'], 2).error.code, 'BROKEN_LINK');
  assert.equal(invoke(['recipe', 'remove', 'delay'], 0, sub).status, 'success');
  assert.equal(existsSync(join(project, 'definitions', 'recipe.yaml')), true);
  assert.deepEqual(invoke(['recipe', 'list']).recipes, []);
});

test('global copies are isolated; updates validate before replacing a version and include tests only on request', (t) => {
  const { global, file, source, invoke } = fixture(t);
  writeFileSync(join(source, '.env'), 'TYPESAFE_API_KEY=private-key');
  writeFileSync(join(source, 'evidence.jsonl'), 'unrelated-secret');
  writeFileSync(join(source, 'tests.json'), 'malformed test suite');
  const add = invoke(['recipe', 'add', source, '--scope', 'global', '--name', 'frozen']);
  assert.equal(add.mode, 'copy');
  const index = join(global, 'recipes.json');
  const original = readFileSync(index, 'utf8');
  assert.doesNotMatch(original, /private-key|unrelated-secret|malformed|tests\.json|decision-registry-/);
  assert.equal(invoke(['test', 'global:frozen'], 2).error.code, 'INVALID_ARGUMENTS');
  writeFileSync(file, JSON.stringify({ ...definition, apiKey: 'private-key' }));
  assert.equal(invoke(['recipe', 'update', 'frozen', source], 2).error.code, 'INVALID_RECIPE');
  assert.equal(readFileSync(index, 'utf8'), original);
  writeFileSync(file, JSON.stringify({ ...definition, version: '2', output: { limits: { accepted: 1 } } }));
  assert.equal(invoke(['recipe', 'update', 'frozen', source, '--include-tests'], 2).status, 'failed');
  assert.equal(readFileSync(index, 'utf8'), original);
  writeFileSync(join(source, 'tests.json'), JSON.stringify(suite));
  const update = invoke(['recipe', 'update', 'global:frozen', source, '--include-tests']);
  assert.equal(update.previous.version, '1');
  assert.equal(update.version, '2');
  assert.ok(update.changed.includes('output'));
  rmSync(source, { recursive: true });
  assert.equal(invoke(['test', 'frozen']).passed, 1);
  assert.equal(invoke(['recipe', 'validate', 'global:frozen']).version, '2');
  assert.equal(invoke(['recipe', 'remove', 'global:frozen']).mode, 'copy');
  assert.equal(invoke(['recipe', 'show', 'frozen'], 2).error.code, 'RECIPE_NOT_FOUND');
});

test('ambiguous names fail before opening either source, while paths and scoped references stay independent', (t) => {
  const { file, source, invoke } = fixture(t);
  invoke(['recipe', 'add', source, '--scope', 'global']);
  invoke(['recipe', 'add', source, '--scope', 'project']);
  assert.deepEqual(invoke(['recipe', 'list']).recipes.map((item: { scope: string }) => item.scope).sort(), ['global', 'project']);
  for (const command of [['run', 'delay', ...preview], ['test', 'delay'], ['recipe', 'remove', 'delay'],
    ['recipe', 'show', 'delay'], ['simulate', 'delay', '--input', '-']]) {
    const result = invoke(command, 2);
    assert.equal(result.error.code, 'AMBIGUOUS_RECIPE');
    assert.match(result.error.message, /project:delay/);
    assert.match(result.error.message, /global:delay/);
  }
  assert.equal(invoke(['recipe', 'validate', './definitions']).status, 'success');
  rmSync(file);
  assert.equal(invoke(['recipe', 'validate', 'delay'], 2).error.code, 'AMBIGUOUS_RECIPE');
  assert.equal(invoke(['run', 'project:delay', ...preview], 2).error.code, 'BROKEN_LINK');
  assert.equal(invoke(['run', 'global:delay', ...preview]).requests.length, 1);
});

test('discovery stops at Git and home, never initializes projects, and accepts only explicit valid overrides', (t) => {
  const { home, project, source, sub, invoke } = fixture(t);
  invoke(['recipe', 'add', source]);
  const nested = join(project, 'src');
  mkdirSync(join(nested, '.decision'));
  assert.deepEqual(invoke(['recipe', 'list'], 0, sub).recipes, []);
  assert.equal(invoke(['recipe', 'show', 'delay', '--project', project], 0, sub).scope, 'project');
  assert.equal(invoke(['test', 'delay', '--project', project], 0, sub).passed, 1);
  rmSync(join(nested, '.decision'), { recursive: true });
  writeFileSync(join(nested, '.git'), 'gitdir: elsewhere');
  assert.deepEqual(invoke(['recipe', 'list'], 0, sub).recipes, []);
  assert.equal(invoke(['recipe', 'add', source, '--scope', 'project'], 2, sub).error.code, 'PROJECT_NOT_FOUND');
  assert.ok(!existsSync(join(sub, '.decision')));
  invoke(['recipe', 'add', source, '--scope', 'global']);
  assert.equal(invoke(['recipe', 'list'], 0, home).recipes.length, 1);
  assert.equal(invoke(['run', 'delay', ...preview, '--project', sub], 2).error.code, 'PROJECT_NOT_FOUND');
  assert.equal(invoke(['recipe', 'validate', 'project:delay'], 2, sub).error.code, 'PROJECT_NOT_FOUND');
  assert.equal(invoke(['recipe', 'validate', 'delay'], 0, sub).scope, 'global');
});

test('untrusted links and symlinked project storage cannot reach files outside the selected root', (t) => {
  const { project, file, home, source, config, invoke } = fixture(t);
  const elsewhere = join(home, 'elsewhere.json');
  writeFileSync(elsewhere, JSON.stringify({ ...definition, description: 'private-key' }));
  assert.equal(invoke(['recipe', 'add', elsewhere, '--mode', 'link'], 2).error.code, 'UNSAFE_RECIPE_PATH');
  invoke(['recipe', 'add', source]);
  rmSync(file);
  symlinkSync(elsewhere, file);
  assert.equal(invoke(['recipe', 'show', 'delay'], 2).error.code, 'UNSAFE_RECIPE_PATH');
  assert.equal(invoke(['recipe', 'add', source, '--scope', 'global'], 2).error.code, 'UNSAFE_RECIPE_PATH');
  rmSync(config, { recursive: true });
  symlinkSync(home, join(project, '.decision'), 'dir');
  assert.equal(invoke(['recipe', 'list'], 2).error.code, 'INVALID_PROJECT');
  assert.ok(!existsSync(join(home, 'recipes.json')));
});

test('an explicit SDK project stays independent of cwd and its registered name works in replay', (t) => {
  const { home, project, source, global, invoke } = fixture(t);
  const record = join(home, 'record.jsonl');
  invoke(['recipe', 'add', source]);
  mkdirSync(global);
  writeFileSync(join(global, 'profiles.json'), JSON.stringify({ work: { model } }));
  writeFileSync(join(global, 'projects.json'), JSON.stringify({ [project]: { profile: 'work', allowedFields: ['item.title'] } }));
  const sdk = pathToFileURL(resolve('src/sdk/index.ts')).href;
  const program = `
    import assert from 'node:assert/strict';
    import { Client, loadRecipe } from ${JSON.stringify(sdk)};
    const [project, home, record] = process.argv.slice(1);
    assert.equal(loadRecipe('delay').error.code, 'RECIPE_NOT_FOUND');
    assert.equal(Client.fromProfile().error.code, 'PROFILE_REQUIRED');
    const loaded = loadRecipe('project:delay', { project });
    const profile = Client.fromProfile(undefined, { project });
    process.chdir(home);
    const input = { items: [{ title: 'Search' }] };
    const options = { allowFields: ['item.title'] };
    assert.equal(profile.client.preview(loaded.recipe, input, options).target.model, '${model}');
    assert.equal(profile.client.previewCheck('Delay?', 'Search', { allowFields: ['item.text'] }).error.code, 'NOT_AUTHORIZED');
    const client = new Client({ model: '${model}', apiKey: 'fixture', fetch: async () => Response.json({
      model: '${model}', usage: {input_tokens: 1, output_tokens: 1}, answers: {q0:{type:'noul',noul:0.9}},
    }) });
    assert.equal((await client.run(loaded.recipe, input, { ...options, record })).status, 'success');
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', program, project, home, record], {
    cwd: project, env: { HOME: home, USERPROFILE: home }, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(child.status, 0, child.stderr);
  const replay = invoke(['replay', record, '--recipe', 'project:delay', '--project', project], 0, home);
  assert.equal(replay.groups.accepted[0].judgments.slow, 0.9);
});

test('a failed replacement retains the previous copy; damaged project metadata never falls back to global', (t) => {
  const { project, home, source, file, config, invoke } = fixture(t);
  invoke(['recipe', 'add', source, '--mode', 'copy']);
  invoke(['recipe', 'add', source, '--scope', 'global']);
  const registry = join(config, 'recipes.json');
  const before = readFileSync(registry, 'utf8');
  writeFileSync(file, JSON.stringify({ ...definition, version: '2' }));
  const preload = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    fs.renameSync = () => { throw Object.assign(new Error('private-path'), {code:'ENOSPC'}); };
    syncBuiltinESMExports();`;
  const child = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
    cli, 'recipe', 'update', 'project:delay', source], { cwd: project, env: { HOME: home, USERPROFILE: home }, encoding: 'utf8' });
  assert.equal(child.status, 1);
  assert.equal(JSON.parse(child.stdout).error.code, 'CONFIG_WRITE_FAILED');
  assert.doesNotMatch(child.stdout + child.stderr, /private-path/);
  assert.equal(readFileSync(registry, 'utf8'), before);
  assert.equal(invoke(['recipe', 'show', 'project:delay']).version, '1');
  writeFileSync(registry, '{broken');
  assert.equal(invoke(['run', 'delay', ...preview], 2).status, 'failed');
  assert.equal(invoke(['recipe', 'show', 'global:delay']).version, '1');
  assert.equal(invoke(['recipe', 'add', source], 2).status, 'failed');
  assert.equal(readFileSync(registry, 'utf8'), '{broken');
});

test('a project link cannot enlarge outbound permissions when its state bindings change', (t) => {
  const { file, source, invoke } = fixture(t);
  invoke(['recipe', 'add', source]);
  const changed = {
    ...definition,
    input: { item: { title: 'string', path: 'string' } },
    judgments: { slow: { ...definition.judgments.slow, state: { title: 'item.title', local: 'item.path' } } },
  };
  writeFileSync(file, JSON.stringify(changed));
  const denied = invoke(['run', 'delay', ...preview], 4);
  assert.equal(denied.error.code, 'NOT_AUTHORIZED');
  assert.deepEqual(denied.plan.required_fields, ['item.path', 'item.title']);
});

test('a redirected parent or changed copy cannot be read as the originally registered definition', (t) => {
  const { source, config, project, invoke } = fixture(t);
  invoke(['recipe', 'add', source, '--mode', 'copy']);
  const path = join(config, 'recipes.json');
  const metadata = JSON.parse(readFileSync(path, 'utf8'));
  metadata.delay.recipe.judgments.slow.question = 'Other question';
  writeFileSync(path, JSON.stringify(metadata));
  assert.equal(invoke(['run', 'delay', ...preview], 2).error.code, 'INVALID_REGISTRY');
  rmSync(path);
  invoke(['recipe', 'add', source]);
  const real = join(project, 'moved');
  renameSync(source, real);
  symlinkSync(real, source, 'dir');
  assert.equal(invoke(['recipe', 'show', 'delay'], 2).error.code, 'UNSAFE_RECIPE_PATH');
});

test('project defaults and field ceilings are owned by the user, not checked-in configuration', (t) => {
  const { project, global, config, sub, invoke } = fixture(t);
  mkdirSync(global);
  writeFileSync(join(global, 'profiles.json'), JSON.stringify({ personal: { model, current: true }, work: { model: 'jev-preview' } }));
  writeFileSync(join(config, 'profiles.json'), JSON.stringify({ bogus: { model: 'jev-latest', current: true } }));
  writeFileSync(join(config, 'permissions.json'), JSON.stringify({ allowedFields: ['item.text'] }));
  const check = ['check', 'Is this delayed?', '--input', '-', '--allow-fields', 'item.text', '--preview'];
  assert.equal(invoke(check, 0, sub, '"example"').target.model, model);
  writeFileSync(join(global, 'projects.json'), JSON.stringify({ [project]: { profile: 'work', allowedFields: ['item.text'] } }));
  assert.equal(invoke(check, 0, sub, '"example"').target.model, 'jev-preview');
  assert.equal(invoke([...check, '--profile', 'personal'], 0, sub, '"example"').target.model, model);
  writeFileSync(join(global, 'permissions.json'), JSON.stringify({ allowedFields: ['item.title'] }));
  assert.equal(invoke([...check, '--model', model], 4, sub, '"example"').error.code, 'NOT_AUTHORIZED');
  const title = ['check', 'Q?', '--input', '-', '--allow-fields', 'item.title', '--fields', 'title', '--preview'];
  assert.equal(invoke([...title, '--profile', 'personal'], 4, sub, '{"title":"private-path"}').error.code, 'NOT_AUTHORIZED');
});
