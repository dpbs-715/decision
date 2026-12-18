import { constants, lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { decode } from '../config/decode.ts';
import { changeProjectRegistry, changeSettings, metadata, validName } from '../config/home.ts';
import { discoverProject, noProject, type Project } from '../config/project.ts';
import { failure, type Failure } from '../core/result.ts';
import { fingerprint, fingerprints } from '../evidence/format.ts';
import { isRow } from '../security/fields.ts';
import { validateSuite } from '../testing/suite-schema.ts';
import { companion, readSource, unsafePath, within, type RecipeSource } from './files.ts';
import { prepareRecipe, type Recipe } from './recipe.ts';

export type Scope = 'global' | 'project';
export type Mode = 'link' | 'copy';
type Fingerprints = ReturnType<typeof fingerprints>;
type Entry = { version: string; hashes: Fingerprints } & (
  | { mode: 'link'; path: string; directory: boolean }
  | { mode: 'copy'; recipe: unknown; tests?: unknown }
);
type Registry = Map<string, Entry>;
interface Match { scope: Scope; name: string; entry: Entry }
export interface RegistryOptions {
  scope?: Scope;
  mode?: Mode;
  name?: string;
  includeTests?: boolean;
}
const invalid = () => failure('INVALID_REGISTRY', 'Invalid recipes.json. Repair the registry before continuing.');
const missing = () => failure('RECIPE_NOT_FOUND', 'No registration matches this name. Use ./ for a local path.');
const alias = (name: string) => validName(name) && !/\.(?:json|ya?ml)$/i.test(name);

function projectIndex(root: string) {
  try {
    const path = join(root, '.decision', 'recipes.json');
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return { status: 'success' as const, value: {} };
    if (!stat.isFile()) return invalid();
    return decode(readFileSync(path, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW }), true);
  } catch {
    return failure('CONFIG_READ_FAILED', 'Could not read the project Recipe registry.');
  }
}

function isEntry(value: unknown): value is Entry {
  if (!isRow(value) || typeof value.version !== 'string' || !isRow(value.hashes)) return false;
  const hashes = value.hashes;
  const keys = ['recipe_fingerprint', 'judgment_fingerprint', 'policy_fingerprint', 'output_fingerprint'];
  if (Object.keys(hashes).length !== keys.length ||
      !keys.every((key) => typeof hashes[key] === 'string' && /^[a-f0-9]{64}$/.test(hashes[key]))) return false;
  const fields = Object.keys(value);
  if (value.mode === 'link') return fields.length === 5 && typeof value.path === 'string' && !!value.path && typeof value.directory === 'boolean';
  return value.mode === 'copy' && isRow(value.recipe) && fields.every((key) => ['mode', 'version', 'hashes', 'recipe', 'tests'].includes(key));
}

function registry(project: Project, scope: Scope): Registry | Failure {
  if (scope === 'project' && !project.root) return noProject();
  const doc = scope === 'global' ? metadata('recipes.json', {}) : projectIndex(project.root!);
  if (doc.status === 'failed') return doc;
  if (!isRow(doc.value)) return invalid();
  const entries: Registry = new Map();
  for (const [name, entry] of Object.entries(doc.value)) {
    if (!alias(name) || !isEntry(entry)) return invalid();
    entries.set(name, entry);
  }
  return entries;
}

function search(project: Project, scope?: Scope): Match[] | Failure {
  const scopes: Scope[] = scope ? [scope] : project.root ? ['project', 'global'] : ['global'];
  const matches: Match[] = [];
  for (const scope of scopes) {
    const entries = registry(project, scope);
    if (!(entries instanceof Map)) return entries;
    for (const [name, entry] of entries) matches.push({ scope, name, entry });
  }
  return matches;
}

function find(project: Project, reference: string, scope?: Scope): Match | Failure {
  const prefix = /^(global|project):/.exec(reference);
  const name = reference.slice(prefix?.[0].length ?? 0);
  if (!alias(name) || (prefix && scope && scope !== prefix[1])) return failure('INVALID_ARGUMENTS', 'Invalid or conflicting Recipe scope or name.');
  const selected = prefix ? (prefix[1] === 'global' ? 'global' : 'project') : scope;
  const entries = search(project, selected);
  if (!Array.isArray(entries)) return entries;
  const matches = entries.filter((entry) => entry.name === name);
  if (matches.length > 1) return failure('AMBIGUOUS_RECIPE', `Choose project:${name} or global:${name}.`);
  return matches[0] ?? missing();
}

function describe({ scope, name, entry }: Match) {
  return { scope, name, mode: entry.mode, version: entry.version, fingerprint: entry.hashes.recipe_fingerprint };
}

export function listRecipes(project: Project, scope?: Scope) {
  const matches = search(project, scope);
  if (!Array.isArray(matches)) return matches;
  return { status: 'success' as const, recipes: matches.map(describe) };
}

export function resolveRecipe(reference: string, project: Project): Failure | (RecipeSource & { registration?: Match }) {
  if (!/^(global|project):/.test(reference) && !alias(reference)) return readSource(reference);
  const match = find(project, reference);
  if ('error' in match) return match;
  const { entry } = match;
  if (entry.mode === 'copy') {
    if (!isRow(entry.recipe) || entry.recipe.version !== entry.version ||
        fingerprint(entry.recipe) !== entry.hashes.recipe_fingerprint) return invalid();
    return { status: 'success', value: entry.recipe, registration: match, ...(entry.tests !== undefined && { tests: entry.tests }) };
  }
  const root = match.scope === 'project' ? project.root : undefined;
  if (root ? isAbsolute(entry.path) : !isAbsolute(entry.path)) return unsafePath();
  const file = root ? resolve(root, entry.path) : entry.path;
  const source = readSource(file, { directory: entry.directory, ...(root && { root }) });
  return source.status === 'failed' ? source : { ...source, registration: match };
}

export function inspectRecipe(reference: string, project: Project) {
  const source = resolveRecipe(reference, project);
  if (source.status === 'failed') return source;
  const prepared = prepareRecipe(source.value);
  if (prepared.status === 'failed') return prepared;
  const { recipe } = prepared;
  const registration = source.registration;
  return {
    status: 'success' as const, name: registration?.name ?? recipe.name, recipe,
    scope: registration?.scope ?? 'path', mode: registration?.entry.mode ?? 'path',
    version: recipe.version, fingerprint: fingerprints(recipe).recipe_fingerprint,
  };
}

// SDK consumers opt into a specific project. A later chdir never selects a different project.
export function loadRecipe(reference: string, options: { project?: string } = {}) {
  const project = options.project === undefined ? {} : discoverProject(options.project);
  return 'error' in project ? project : inspectRecipe(reference, project);
}

function registration(project: Project, scope: Scope, mode: Mode, source: RecipeSource, recipe: Recipe, includeTests: boolean): Entry | Failure {
  const meta = { version: recipe.version, hashes: fingerprints(recipe) };
  if (mode === 'link') {
    if (includeTests) return failure('INVALID_ARGUMENTS', 'Only copies accept --include-tests. Directory links load tests on demand.');
    const file = source.file!;
    if (scope === 'project' && !within(project.root!, file)) return unsafePath();
    const path = scope === 'project' ? relative(project.root!, file) : file;
    return { ...meta, mode, path, directory: Boolean(source.directory) };
  }
  if (!includeTests) return { ...meta, mode, recipe };
  const suite = companion(source);
  if (suite.status === 'failed') return suite;
  if (!validateSuite(suite.value)) return failure('INVALID_TEST_SUITE', 'Cannot copy an invalid test suite.');
  return { ...meta, mode, recipe, tests: suite.value };
}

export function changeRecipe(project: Project, operation: 'add' | 'update' | 'remove', target: string,
  path: string | undefined, options: RegistryOptions) {
  const match = operation === 'add' ? undefined : find(project, target, options.scope);
  if (match && 'error' in match) return match;
  const scope = match?.scope ?? options.scope ?? 'project';
  if (scope === 'project' && !project.root) return noProject();
  const change = (save: (name: 'recipes.json', value: unknown) => void) => {
    const entries = registry(project, scope);
    if (!(entries instanceof Map)) return entries;
    const previous = match && entries.get(match.name);
    if (match && !isDeepStrictEqual(previous, match.entry)) {
      return failure('CONFIG_BUSY', 'The registration changed. Review it before retrying.');
    }
    if (operation === 'remove' && match) {
      entries.delete(match.name);
      save('recipes.json', Object.fromEntries(entries));
      return { status: 'success' as const, action: operation, ...describe(match) };
    }
    const source = readSource(path ?? target);
    if (source.status === 'failed') return source;
    const prepared = prepareRecipe(source.value);
    if (prepared.status === 'failed') return prepared;
    const name = match?.name ?? options.name ?? prepared.recipe.name;
    if (!alias(name)) return failure('INVALID_ARGUMENTS', 'Supply a valid registration alias with --name.');
    if (!match && entries.has(name)) return failure('RECIPE_EXISTS', 'This name is registered. Use recipe update.');
    const mode = options.mode ?? previous?.mode ?? (scope === 'project' ? 'link' : 'copy');
    const entry = registration(project, scope, mode, source, prepared.recipe, options.includeTests ?? false);
    if ('error' in entry) return entry;
    entries.set(name, entry);
    save('recipes.json', Object.fromEntries(entries));
    const changed = previous && (Object.keys(entry.hashes) as (keyof Fingerprints)[])
      .filter((key) => previous.hashes[key] !== entry.hashes[key]).map((key) => key.replace('_fingerprint', ''));
    return { status: 'success' as const, action: operation, ...describe({ scope, name, entry }),
      ...(match && { previous: describe(match), changed }) };
  };
  return scope === 'project' ? changeProjectRegistry(project.root!, change) : changeSettings(change);
}
