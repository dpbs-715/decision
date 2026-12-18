import { parseDocument } from 'yaml';
import { failure, type Failure } from '../core/result.ts';

export type Document = Failure | { status: 'success'; value: unknown };

export function decode(text: string, json: boolean): Document {
  try {
    // Strict JSON syntax plus the duplicate-key checks JSON.parse alone omits.
    const value: unknown = json ? JSON.parse(text) : undefined;
    const document = parseDocument(text, {
      schema: 'core', stringKeys: true, uniqueKeys: true, merge: false, resolveKnownTags: false,
    });
    const issue = document.errors[0] ?? document.warnings[0];
    if (issue) return failure('INVALID_DOCUMENT', `Invalid document: ${issue.code}.`);
    return { status: 'success', value: json ? value : document.toJS({ maxAliasCount: 0 }) };
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof ReferenceError || error instanceof RangeError)) throw error;
    return failure('INVALID_DOCUMENT', 'Expected a single JSON or YAML document without aliases.');
  }
}
