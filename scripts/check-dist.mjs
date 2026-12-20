import assert from 'node:assert/strict';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';

// tsc does not remove outputs from deleted sources. Fail closed instead of cleaning a user-owned directory.
function files(root) {
  const result = [];
  if (!lstatSync(root).isDirectory()) throw new Error(`Expected a real directory: ${root}`);
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = `${root}/${entry.name}`;
    if (entry.isDirectory()) result.push(...files(path));
    else if (entry.isFile()) result.push(path);
    else throw new Error(`Unexpected build output or link: ${path}`);
  }
  return result;
}

const schema = 'schemas/recipe.v1.json';
const docs = ['docs/README.zh-CN.md', 'skills/decision/SKILL.md'];
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
export const manifest = read('package.json');
assert.deepEqual(manifest.files.toSorted(), [
  'dist/src/**/*.js', 'dist/src/**/*.d.ts', `dist/${schema}`, ...docs,
].sort(), 'Review changes to the package allowlist before packing.');

const outputs = new Set([`dist/${schema}`]);
for (const path of files('src')) {
  if (!path.endsWith('.ts') || path.endsWith('.d.ts')) continue;
  const name = `dist/${path.slice(0, -3)}`;
  outputs.add(`${name}.js`);
  outputs.add(`${name}.d.ts`);
}
const actual = new Set(files('dist'));
for (const file of actual) if (!outputs.has(file)) throw new Error(`Unexpected build output: ${file}. Inspect it before packing.`);
for (const file of outputs) if (!actual.has(file)) throw new Error(`Missing build output: ${file}`);
assert.deepEqual(read(`dist/${schema}`), read(schema), 'The compiled Recipe schema is stale.');
export const packageFiles = ['package.json', 'LICENSE', 'README.md', ...docs, ...outputs].sort();
