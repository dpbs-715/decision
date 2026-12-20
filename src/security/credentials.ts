import { createRequire } from 'node:module';
import { parseEnv } from 'node:util';
import { readUserFile, validName } from '../config/home.ts';
import { failure, type Failure } from '../core/result.ts';
import { endpoint } from '../providers/jev-models.ts';

const require = createRequire(import.meta.url);
const service = `decision:typesafe:${endpoint}`;
export const builtIn = (name: string) => name === 'env' || name === 'env-file';
export const validSource = (name: unknown): name is string => validName(name) && name === name.toLowerCase();
const missing = () => failure('MISSING_CREDENTIAL', 'The selected TypeSafe credential is not configured.');

export function validateSecret(value: string | null | undefined): string | Failure {
  const key = value?.trim();
  if (!key) return missing();
  if (!/^[\x21-\x7e]+$/.test(key) || key.length > 8192) {
    return failure('INVALID_CREDENTIAL', 'Expected a single API key without whitespace.');
  }
  return key;
}

// Load the native binding only on explicit keyring operations. No key is placed in argv.
export function withEntry<T>(name: string, operation: (entry: import('@napi-rs/keyring').Entry) => T): T | Failure {
  if (!validSource(name) || builtIn(name)) return failure('INVALID_ARGUMENTS', 'Select a lowercase system credential alias.');
  try {
    const { Entry } = require('@napi-rs/keyring') as typeof import('@napi-rs/keyring');
    const entry = new Entry(service, name, { linux: { store: 'secret-service' } });
    return operation(entry);
  } catch {
    return failure('SECURE_STORE_UNAVAILABLE', 'The system credential store is unavailable or locked. No other source was used.');
  }
}

export function resolveCredential(source: string): string | Failure {
  if (source === 'env') return validateSecret(process.env.TYPESAFE_API_KEY);
  if (source === 'env-file') {
    const text = readUserFile('.env');
    if (text === undefined) return missing();
    if (typeof text !== 'string') return text;
    try {
      return validateSecret(parseEnv(text).TYPESAFE_API_KEY);
    } catch {
      return failure('INVALID_CREDENTIAL', 'Unable to parse the user credential file.');
    }
  }
  return withEntry(source, (entry) => validateSecret(entry.getPassword()));
}
