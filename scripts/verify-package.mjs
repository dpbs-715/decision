import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

const pnpm = process.env.npm_execpath;
assert.ok(pnpm && /pnpm(?:\.c?js)?$/.test(pnpm), 'Run with pnpm verify:package.');
const root = process.cwd();
const installer = process.argv[2] ?? 'offline';
assert.ok(['offline', 'pnpm', 'npm'].includes(installer), 'Choose offline, pnpm or npm.');
const work = mkdtempSync(join(tmpdir(), 'decision package '));
const win = process.platform === 'win32';
const env = {
  HOME: work, USERPROFILE: work, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`,
  ...(win && { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, TEMP: work, TMP: work }),
  npm_config_userconfig: join(work, 'empty.npmrc'), npm_config_update_notifier: 'false',
};
function run(command, args, { cwd = work, input, status = 0, extraEnv } = {}) {
  const child = spawnSync(command, args, { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8', input, timeout: 90_000 });
  assert.ifError(child.error);
  assert.equal(child.status, status, `${command} failed: ${child.stderr || child.stdout}`);
  return child.stdout;
}

try {
  const flags = ['pack', '--json', '--offline'];
  const pack = win ? [process.env.ComSpec, ['/d', '/c', 'npm', ...flags]] : ['npm', flags];
  const packed = run(...pack, { cwd: root, extraEnv: { npm_config_pack_destination: work } });
  const [info] = JSON.parse(packed);
  const { manifest, packageFiles } = await import('./check-dist.mjs');
  assert.equal(manifest.name, '@decision-cli/decision');
  assert.equal(manifest.license, 'MIT');
  assert.equal(manifest.type, 'module');
  assert.equal(info.name, manifest.name);
  assert.equal(info.version, manifest.version);
  assert.deepEqual(info.files.map((file) => file.path).sort(), packageFiles, 'Unexpected npm tarball contents');
  const consumer = { private: true, type: 'module', dependencies: { [manifest.name]: `file:${info.filename}` } };
  writeFileSync(join(work, 'package.json'), JSON.stringify(consumer));
  // Reuse pnpm's local dependency cache, not the checkout's node_modules or any application credentials.
  const cache = Object.fromEntries(['HOME', 'USERPROFILE', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'LOCALAPPDATA', 'APPDATA', 'PNPM_HOME']
    .filter((name) => process.env[name]).map((name) => [name, process.env[name]]));
  if (installer === 'npm') {
    const flags = ['install', '--ignore-scripts', '--no-fund', '--no-audit', '--registry=https://registry.npmjs.org/'];
    if (win) run(process.env.ComSpec, ['/d', '/c', 'npm', ...flags]);
    else run('npm', flags);
  } else {
    const mode = installer === 'offline' ? '--offline' : '--registry=https://registry.npmjs.org/';
    run(process.execPath, [pnpm, 'install', mode, '--ignore-scripts'], { extraEnv: installer === 'offline' ? cache : {} });
  }
  const installed = join(work, 'node_modules', manifest.name);
  const metadata = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
  for (const key of ['name', 'version', 'license', 'bin', 'exports', 'types', 'dependencies']) assert.deepEqual(metadata[key], manifest[key]);
  for (const path of packageFiles) {
    if (path !== 'package.json') assert.ok(readFileSync(join(installed, path)).equals(readFileSync(path)), `Changed file: ${path}`);
  }
  const version = win ? run(process.env.ComSpec, ['/d', '/c', 'node_modules\\.bin\\decision.cmd', '--version'])
    : run('./node_modules/.bin/decision', ['--version']);
  assert.equal(version.trim(), manifest.version);
  const cli = (args, options) => run(process.execPath, [join(installed, metadata.bin.decision), ...args], options);
  assert.match(cli(['--help']), /decision eval run/);
  assert.match(readFileSync(join(installed, 'skills/decision/SKILL.md'), 'utf8'), /--batch-size auto --concurrency auto/);
  const auto = JSON.parse(cli(['rank', 'test', '--input', '-', '--model', 'jev-1.16.0', '--preview',
    '--allow-fields', 'context.query,item.text', '--batch-size', 'auto', '--concurrency', 'auto'], { input: '["A", "B"]' }));
  assert.equal(auto.requests.length, 1);
  assert.equal(auto.schedule.effective_concurrency, 1);
  assert.deepEqual(auto.requests[0].body.questions.q1.instructions.candidate, { text: 'B' });
  const sample = resolve('examples/layout-review');
  assert.match(cli(['test', sample, '--format', 'table']), /passed=3 failed=0/);
  assert.match(cli(['test', sample, '--format', 'text']), /status=passed/);
  const old = JSON.parse(cli(['replay', resolve('tests/fixtures/legacy-v1.jsonl')]));
  assert.equal(old.groups.accepted.length, 1);
  const denied = JSON.parse(cli(['check', 'Useful?', '--input', '-', '--model', 'jev-1.16.0', '--preview'],
    { input: 'synthetic', status: 4 }));
  assert.equal(denied.error.code, 'NOT_AUTHORIZED');
  assert.equal(JSON.parse(cli(['auth', 'list'])).credentials.length, 0);
  copyFileSync('scripts/consumer.mts', join(work, 'consumer.mts'));
  run(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '--strict', '--module', 'nodenext', '--target', 'es2024',
    '--resolveJsonModule', '--typeRoots', resolve('node_modules/@types'), '--types', 'node', 'consumer.mts']);
  run(process.execPath, ['consumer.mjs']);
  console.log(JSON.stringify({ package: info.id, files: info.entryCount, bytes: info.size, integrity: info.integrity,
    node: process.version, platform: process.platform, arch: process.arch, installer, installed: true, cli: 'passed', sdk: 'passed' }));
} finally {
  rmSync(work, { recursive: true, force: true });
}
