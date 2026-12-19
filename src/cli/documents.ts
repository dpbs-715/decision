import { readFileSync, readSync } from 'node:fs';
import { extname } from 'node:path';
import { decode, type Document } from '../config/decode.ts';
import { failure, type Failure } from '../core/result.ts';

const extensions = ['.yaml', '.yml', '.json'];

const stdinLimit = 32 * 1024 * 1024;

function readStdin(): string | Failure {
  const chunks: Buffer[] = [];
  let length = 0;
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    const count = readSync(0, buffer, 0, buffer.length, null);
    if (!count) return Buffer.concat(chunks).toString('utf8');
    length += count;
    if (length > stdinLimit) return failure('INPUT_TOO_LARGE', 'Standard input exceeds 32 MiB.');
    chunks.push(Buffer.from(buffer.subarray(0, count)));
  }
}

function decodeLines(text: string): Document {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const items: unknown[] = [];
  for (const [index, line] of lines.entries()) {
    const item = decode(line, true);
    if (item.status === 'failed') return failure('INVALID_DOCUMENT', `Invalid JSONL at line ${index + 1}.`);
    items.push(item.value);
  }
  return { status: 'success', value: items };
}

export function loadDocument(path: string, entry?: 'text-input' | 'records'): Document {
  let text: string;
  try {
    if ((entry === 'text-input' || entry === 'records') && extname(path) === '.jsonl') {
      return decodeLines(readFileSync(path, 'utf8'));
    }
    if (entry === 'text-input' && extname(path) === '.txt') {
      return { status: 'success', value: readFileSync(path, 'utf8') };
    }
    if (path !== '-' && !extensions.includes(extname(path))) {
      return failure('INVALID_DOCUMENT', 'Only .json, .yaml and .yml files are supported.');
    }
    const content = path === '-' ? readStdin() : readFileSync(path, 'utf8');
    if (typeof content !== 'string') return content;
    text = content;
  } catch (error) {
    if (!(error instanceof Error && 'code' in error)) throw error;
    if (error.code === 'ENOENT') return failure('FILE_NOT_FOUND', 'The specified file does not exist.');
    return failure('FILE_READ_ERROR', 'Could not read the specified file.');
  }
  return decode(text, extname(path) === '.json');
}
