import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { decode, type Document } from '../config/decode.ts';
import { failure, type Failure } from '../core/result.ts';

const extensions = ['.yaml', '.yml', '.json'];
export const unsafePath = () => failure('UNSAFE_RECIPE_PATH', 'Use a regular file. Project links must stay inside the project.');
export const noCases = () => failure('INVALID_ARGUMENTS', 'Supply --cases <file|-> or use a directory with a tests file.');

export function within(root: string, file: string) {
  const path = relative(root, file);
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
}

export interface RecipeSource {
  status: 'success';
  value: unknown;
  file?: string;
  directory?: string;
  tests?: unknown;
}

function entry(directory: string, name: 'recipe' | 'tests'): string | Failure {
  const files = readdirSync(directory).filter((file) => extensions.some((extension) => file === name + extension));
  if (!files.length) return failure('FILE_NOT_FOUND', `No ${name} file in the specified directory.`);
  if (files.length > 1) return failure('AMBIGUOUS_FILE', `Specify exactly one ${name} file.`);
  return join(directory, files[0]!);
}

function readError(error: unknown) {
  if (!(error instanceof Error && 'code' in error)) throw error;
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return failure('FILE_NOT_FOUND', 'The selected file does not exist.');
  return failure('FILE_READ_ERROR', 'Could not read the selected file.');
}

function readFile(path: string): Document {
  if (!extensions.includes(extname(path))) return failure('INVALID_DOCUMENT', 'Use .json, .yaml or .yml for a recipe or suite.');
  if (!lstatSync(path).isFile()) return unsafePath();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) return unsafePath();
    return decode(readFileSync(fd, 'utf8'), extname(path) === '.json');
  } finally {
    closeSync(fd);
  }
}

// Pin a directory registration to the exact selected entry. A new sibling is never a substitute.
export function readSource(path: string, linked?: { directory: boolean; root?: string }): RecipeSource | Failure {
  try {
    const target = resolve(path);
    if (linked?.root && !within(linked.root, target)) return unsafePath();
    const stat = lstatSync(target);
    if (stat.isSymbolicLink() || (linked && !stat.isFile())) return unsafePath();
    const canonical = realpathSync(target);
    if (linked && canonical !== target) return unsafePath();
    const file = stat.isDirectory() ? entry(canonical, 'recipe') : canonical;
    if (typeof file !== 'string') return file;
    const doc = readFile(file);
    if (doc.status === 'failed') return doc;
    return { ...doc, file, ...((stat.isDirectory() || linked?.directory) && { directory: dirname(file) }) };
  } catch (error) {
    const result = readError(error);
    if (linked && result.error.code === 'FILE_NOT_FOUND') return failure('BROKEN_LINK', 'The registered Recipe source is missing.');
    return result;
  }
}

export function companion(source: RecipeSource): Document {
  if (source.tests !== undefined) return { status: 'success', value: source.tests };
  if (!source.directory) return noCases();
  try {
    const file = entry(source.directory, 'tests');
    return typeof file === 'string' ? readFile(file) : file;
  } catch (error) {
    return readError(error);
  }
}
