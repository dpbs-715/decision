import { closeSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { stringify } from 'yaml';
import { decode } from '../config/decode.ts';
import { failure } from '../core/result.ts';
import { portableRecipe } from '../recipes/export.ts';

// Validate the serialized representation as well: YAML aliases and implicit type changes are not portable.
export function writeRecipe(definition: unknown, path: string) {
  const output = portableRecipe(definition);
  if (output.status === 'failed') return output;
  const extension = extname(path);
  if (!['.json', '.yaml', '.yml'].includes(extension)) return failure('INVALID_ARGUMENTS', 'Select a new .json, .yaml or .yml file.');
  const json = extension === '.json';
  const text = json ? JSON.stringify(output.recipe, null, 2) + '\n' : stringify(output.recipe, { aliasDuplicateObjects: false, lineWidth: 0 });
  const parsed = decode(text, json);
  if (parsed.status === 'failed' || !isDeepStrictEqual(output.recipe, parsed.value)) {
    return failure('UNSAFE_EXPORT', 'The definition cannot be represented without changing its meaning.');
  }
  let created = false;
  try {
    const fd = openSync(path, 'wx', 0o600);
    created = true;
    try { writeFileSync(fd, text); } finally { closeSync(fd); }
  } catch {
    if (created) {
      try { unlinkSync(path); } catch { return failure('EXPORT_FAILED', 'The incomplete export could not be removed.'); }
    }
    return failure('EXPORT_FAILED', 'Could not write the Recipe. Choose a new file in an existing directory.');
  }
  return { status: 'success' as const, name: output.recipe.name, version: output.recipe.version, format: json ? 'json' : 'yaml' };
}
