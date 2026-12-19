import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { failure, type Failure } from '../core/result.ts';
import { isRow } from './fields.ts';

export type ImageInput = { type: 'image' } & (
  | { source: 'file'; path: string }
  | { source: 'data-url' | 'base64'; data: string }
  | { source: 'bytes'; data: Uint8Array | ArrayBuffer }
);
export type ImageFormat = 'png' | 'jpeg';
export interface ProviderImage {
  type: 'image';
  format: ImageFormat;
  width: number;
  height: number;
  data: Uint8Array;
}
export type ImagePreview = Omit<ProviderImage, 'data'> & { bytes: number };

const maxFileBytes = 16 * 1024 * 1024;
const maxSide = 1568;
const maxEncodedLength = Math.ceil(maxFileBytes / 3) * 4;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const invalid = () => failure('INVALID_IMAGE', 'Supply a complete still PNG or JPEG with an explicit image source.');
const tooLarge = () => failure('INPUT_TOO_LARGE', 'An image exceeds 16 MiB or 1568 pixels per side.');

function localPath(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || /^[/\\]{2}/.test(value) ||
      (/^[a-z][a-z\d+.-]*:/i.test(value) && !(process.platform === 'win32' && /^[a-z]:[/\\]/i.test(value)))) return;
  return resolve(value);
}

function readLocal(path: string) {
  try {
    if (!lstatSync(path).isFile()) return invalid();
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || !stat.size) return invalid();
      if (stat.size > maxFileBytes) return tooLarge();
      const bytes = Buffer.alloc(stat.size);
      for (let offset = 0; offset < bytes.length;) {
        const n = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (!n) return invalid();
        offset += n;
      }
      return fstatSync(fd).size === stat.size ? bytes : invalid();
    } finally { closeSync(fd); }
  } catch {
    return failure('FILE_READ_ERROR', 'Could not read the approved image file.');
  }
}

function decodeBase64(value: string) {
  if (value.length > maxEncodedLength) return tooLarge();
  const data = Buffer.from(value, 'base64');
  if (data.length > maxFileBytes) return tooLarge();
  // Buffer accepts whitespace, URL-safe alphabets and malformed padding. Require a canonical encoding.
  return data.length && data.toString('base64') === value ? data : invalid();
}

function pngDimensions(data: Buffer) {
  if (data.length < 45 || data.readUInt32BE(8) !== 13 || data.toString('latin1', 12, 16) !== 'IHDR') return invalid();
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  if (!width || !height) return invalid();
  if (width > maxSide || height > maxSide) return tooLarge();
  const interlaced = data[28] === 1;
  const compressed: Buffer[] = [];
  let end = false;
  for (let offset = 33; offset < data.length;) {
    const size = data.readUInt32BE(offset);
    const name = data.toString('latin1', offset + 4, offset + 8);
    if (offset + size + 12 > data.length || ['acTL', 'fcTL', 'fdAT', 'IHDR'].includes(name)) return invalid();
    if (interlaced && name === 'IDAT') compressed.push(data.subarray(offset + 8, offset + 8 + size));
    offset += size + 12;
    if (name === 'IEND') {
      if (offset !== data.length || size) return invalid();
      end = true;
    }
  }
  if (!end || data[28]! > 1) return invalid();
  // pngjs bounds ordinary rows but uses an unrestricted inflate for Adam7. Check that stream first.
  if (interlaced) inflateSync(Buffer.concat(compressed), { maxOutputLength: height * (width * 8 + 16) });
  PNG.sync.read(data, { checkCRC: true });
  return { width, height };
}

function inspect(data: Buffer, declared?: string): ProviderImage | Failure {
  if (data.length > maxFileBytes) return tooLarge();
  const format = data.subarray(0, 8).equals(pngSignature) ? 'png' : 'jpeg';
  if (declared && format !== declared) return invalid();
  if (format === 'jpeg' && (data.length < 4 || data.readUInt16BE() !== 0xffd8 || data.readUInt16BE(data.length - 2) !== 0xffd9)) return invalid();
  try {
    const dimensions = format === 'png' ? pngDimensions(data) : jpeg.decode(data, {
      tolerantDecoding: false, maxResolutionInMP: maxSide ** 2 / 1e6, maxMemoryUsageInMB: 128, useTArray: true,
    });
    if ('error' in dimensions) return dimensions;
    const { width, height } = dimensions;
    if (!width || !height) return invalid();
    if (width > maxSide || height > maxSide) return tooLarge();
    return { type: 'image', format, width, height, data: new Uint8Array(data) };
  } catch { return invalid(); }
}

// Cache only within one preflight. Neither a subsequent run nor a retry reopens a prior plan's files.
export function imageReader(approved: readonly string[] = []) {
  const files = new Set(Array.isArray(approved) ? approved.map(localPath) : []);
  const byFile = new Map<string, ProviderImage>();
  const byValue = new WeakMap<object, ProviderImage>();
  return (value: unknown): ProviderImage | Failure => {
    if (!isRow(value) || value.type !== 'image' || Object.keys(value).length !== 3) return invalid();
    const existing = byValue.get(value);
    if (existing) return existing;
    const { source, data } = value;
    let decoded: Buffer | Failure;
    let declared: string | undefined;
    let path: string | undefined;
    if (source === 'file') {
      path = localPath(value.path);
      if (!path) return invalid();
      if (!files.has(path)) return failure('NOT_AUTHORIZED', 'Explicitly approve each local image file.');
      const cached = byFile.get(path);
      if (cached) return cached;
      decoded = readLocal(path);
    } else if (source === 'bytes' && (data instanceof Uint8Array || data instanceof ArrayBuffer)) {
      if (data.byteLength > maxFileBytes) return tooLarge();
      decoded = Buffer.from(new Uint8Array(data));
    } else if (source === 'base64' && typeof data === 'string') {
      decoded = decodeBase64(data);
    } else if (source === 'data-url' && typeof data === 'string') {
      const match = /^data:image\/(png|jpeg);base64,/.exec(data);
      if (!match) return invalid();
      declared = match[1];
      decoded = decodeBase64(data.slice(match[0].length));
    } else return invalid();
    if (!Buffer.isBuffer(decoded)) return decoded;
    const result = inspect(decoded, declared);
    if ('error' in result) return result;
    byValue.set(value, result);
    if (path) byFile.set(path, result);
    return result;
  };
}
