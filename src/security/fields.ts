import { posix, win32 } from 'node:path';
import { validateId } from '../core/engine.ts';
import { failure, type Failure } from '../core/result.ts';
import type { Origin, Value } from '../core/types.ts';
import type { InputRow, RunInput, RunOptions } from '../runtime/types.ts';

const namePattern = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const localOnly = new Set(['expected', 'gold', 'credentials', 'credential', 'password', 'secret', 'apikey', 'token',
  'authorization', 'accesstoken', 'refreshtoken', 'typesafeapikey', 'prototype', 'constructor', 'proto']);

// Reject common encoded image payloads on text-only paths. Ordinary paths and URLs stay inert text.
export function encodedImage(value: unknown) {
  return typeof value === 'string' && /data:image\/[a-z\d.+-]+[;,]|iVBORw0KGgo|\/9j\/[a-z\d+/]{8}/i.test(value);
}

export function unsafeId(id: string, recording: boolean) {
  return encodedImage(id) || (recording && (posix.isAbsolute(id) || win32.isAbsolute(id)));
}

export function validField(name: string) {
  return typeof name === 'string' && namePattern.test(name) && !localOnly.has(name.replace(/[_-]/g, '').toLowerCase());
}

export function uniqueFields(names: readonly string[]) {
  return Array.isArray(names) && names.every(validField) && new Set(names).size === names.length;
}

export function isRow(value: unknown): value is InputRow {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isRunInput(value: unknown): value is RunInput {
  return isRow(value) && (value.context === undefined || isRow(value.context)) &&
    Array.isArray(value.items) && value.items.length > 0 && value.items.every(isRow);
}

export function fieldPaths(names: unknown): names is string[] {
  return Array.isArray(names) && names.every((name) =>
    typeof name === 'string' && /^(context|item)\.[A-Za-z_][A-Za-z0-9_-]*$/.test(name));
}

export function authorize(required: readonly string[], grant?: readonly string[], ceiling?: readonly string[]) {
  if (!fieldPaths(grant) || (ceiling !== undefined && !fieldPaths(ceiling))) return false;
  return required.every((path) => grant.includes(path) && (ceiling === undefined || ceiling.includes(path)));
}

export function own(row: InputRow, field: string) {
  return Object.hasOwn(row, field) ? row[field] : undefined;
}

export interface Association extends Origin { id?: string }

export function associate(items: readonly InputRow[], { idField, returnFields = [] }: RunOptions): Association[] | Failure {
  if ((idField !== undefined && !validField(idField)) || !uniqueFields(returnFields)) {
    return failure('INVALID_FIELD', 'Specify distinct, non-sensitive local fields.');
  }
  const ids = new Set<string>();
  const result: Association[] = [];
  for (const [index, item] of items.entries()) {
    const origin: Association = { index };
    if (idField) {
      const id = own(item, idField);
      const error = validateId(id, index, ids);
      if (error) return error;
      origin.id = id as string;
    }
    if (returnFields.length) {
      const fields: Record<string, Value | boolean> = {};
      for (const name of returnFields) {
        const value = own(item, name);
        if (encodedImage(value) || (value !== null && typeof value !== 'string' && typeof value !== 'boolean' &&
            !(typeof value === 'number' && Number.isFinite(value)))) {
          return failure('INVALID_INPUT', `Item ${index} requires a scalar return field "${name}".`);
        }
        fields[name] = value;
      }
      origin.fields = fields;
    }
    result.push(origin);
  }
  return result;
}
