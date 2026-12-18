import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { failure, type Failure } from '../core/result.ts';
import { decode, type Document } from './decode.ts';

type Metadata = 'profiles.json' | 'permissions.json' | 'auth.json' | 'projects.json' | 'recipes.json';

export function validName(name: unknown): name is string {
  return typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(name);
}

function userDirectory() {
  const home = homedir();
  if (!isAbsolute(home)) return failure('INVALID_CONFIG', 'Expected an absolute home directory.');
  const path = join(home, '.decision');
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022))))) {
    return failure('INVALID_CONFIG', 'Use a user-owned ~/.decision directory that others cannot modify.');
  }
  return path;
}

export function readUserFile(name: Metadata | '.env'): string | undefined | Failure {
  try {
    const root = userDirectory();
    if (typeof root !== 'string') return root;
    const path = join(root, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isFile()) return failure('INVALID_CONFIG', 'Expected a regular user configuration file.');
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || (process.getuid && (file.uid !== process.getuid() || (file.mode & 0o022)))) {
        return failure('INVALID_CONFIG', 'User configuration must be owned and writable only by its owner.');
      }
      if (name === '.env' && process.getuid && (file.mode & 0o077)) {
        return failure('UNSAFE_CREDENTIAL_FILE', 'Restrict the file first: chmod 600 ~/.decision/.env');
      }
      return readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return failure('CONFIG_READ_FAILED', 'Could not read the user configuration.');
  }
}

export function metadata(name: Metadata, empty: unknown): Document {
  const text = readUserFile(name);
  if (text === undefined) return { status: 'success', value: empty };
  if (typeof text !== 'string') return text;
  const result = decode(text, true);
  return result.status === 'success' ? result : failure('INVALID_CONFIG', `Invalid JSON or duplicate keys in ${name}.`);
}

type Change<T> = (save: (name: Metadata, value: unknown) => void) => T;

// A project write never creates a missing anchor or follows a replacement symlink.
export function changeProjectRegistry<T>(project: string, action: Change<T>): T | Failure {
  const root = join(project, '.decision');
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    return failure('INVALID_PROJECT', 'Expected a project with an existing .decision directory.');
  }
  return changeFiles(root, action);
}

export function changeSettings<T>(action: Change<T>): T | Failure {
  try {
    const root = userDirectory();
    if (typeof root !== 'string') return root;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    return changeFiles(root, action);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error)) throw error;
    return failure('CONFIG_WRITE_FAILED', 'Could not open the user configuration directory.');
  }
}

// One lock per scope protects reference checks and read-modify-write operations.
function changeFiles<T>(root: string, action: Change<T>): T | Failure {
  let lock: string | undefined;
  try {
    const path = join(root, '.settings.lock');
    const fd = openSync(path, 'wx', 0o600);
    lock = path;
    closeSync(fd);
    return action((name, value) => {
      const temp = join(root, `.${name}.${randomUUID()}`);
      try {
        writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
        renameSync(temp, join(root, name));
      } finally {
        rmSync(temp, { force: true });
      }
    });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error)) throw error;
    if (!lock && error.code === 'EEXIST') return failure('CONFIG_BUSY', 'Another operation holds the settings lock.');
    return failure('CONFIG_WRITE_FAILED', 'Could not save your settings. Check the directory permissions.');
  } finally {
    if (lock) rmSync(lock, { force: true });
  }
}
