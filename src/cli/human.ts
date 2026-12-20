import stringWidth from 'string-width';
import type { ResultRow } from '../core/types.ts';
import type { ComparisonReport, EvaluationReport, PredictionReport, ScoreReport } from '../evaluation/types.ts';
import type { ReplayResult } from '../evidence/replay.ts';
import type { PreviewResult, RunResult, RunStats } from '../runtime/types.ts';
import type { SimulationResult } from '../testing/simulate.ts';
import type { TestResult } from '../testing/suite.ts';
import { buckets } from './output.ts';

type Report = RunResult | PreviewResult | ReplayResult | SimulationResult | TestResult | ScoreReport | ComparisonReport
  | EvaluationReport | (PredictionReport & { execution: RunStats });
type Format = 'table' | 'text';
type Cells = Record<string, string | number | undefined>;

// Data may contain terminal control sequences or newlines. Only the renderer may break lines.
function clean(value: string) {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function wrap(cell: string, width: number) {
  if (stringWidth(cell) <= width) return [cell];
  const lines: string[] = [];
  let line = '';
  let used = 0;
  for (const word of cell.split(/(?<=\s)/u)) {
    const size = stringWidth(word);
    if (used && used + size > width) {
      lines.push(line);
      line = '';
      used = 0;
    }
    if (size <= width) {
      line += word;
      used += size;
      continue;
    }
    for (const { segment } of graphemes.segment(word)) {
      const columns = stringWidth(segment);
      if (used + columns > width) {
        lines.push(line);
        line = '';
        used = 0;
      }
      line += segment;
      used += columns;
    }
  }
  return [...lines, line];
}

function render(rows: Cells[], format: Format): string[] {
  if (!rows.length) return [];
  const keys = [...new Set(rows.flatMap((row) => Object.keys(row).filter((key) => row[key] !== undefined)))];
  if (format === 'text') return rows.map((row) => keys.filter((key) => row[key] !== undefined)
    .map((key) => `${key}=${clean(String(row[key]))}`).join('  '));
  const cells = [keys.map((key) => key.toUpperCase()), ...rows.map((row) => keys.map((key) => clean(String(row[key] ?? '-'))))];
  const widths = keys.map((_, i) => cells.reduce((width, row) => Math.max(width, stringWidth(row[i]!)), 0));
  // Share the remaining width among wide columns without stretching every row to the longest input.
  let available = (process.stdout.columns || 120) - (keys.length - 1) * 3;
  const order = widths.map((_, i) => i).sort((a, b) => widths[a]! - widths[b]!);
  for (const [n, i] of order.entries()) {
    const share = Math.floor(available / (keys.length - n));
    widths[i] = Math.min(widths[i]!, Math.max(keys[i]!.length, share));
    available -= widths[i]!;
  }
  const lines = cells.flatMap((row) => {
    const columns = row.map((cell, i) => wrap(cell, widths[i]!));
    const height = Math.max(...columns.map((column) => column.length));
    return Array.from({ length: height }, (_, n) => columns.map((column, i) => {
      const part = column[n] ?? '';
      return part + ' '.repeat(widths[i]! - stringWidth(part));
    }).join(' | ').trimEnd());
  });
  lines.splice(1, 0, widths.map((width) => '-'.repeat(width)).join('-+-'));
  return lines;
}

function pairs(fields: Readonly<Record<string, unknown>>) {
  return Object.entries(fields).map(([name, value]) => `${name}=${JSON.stringify(value)}`).join(', ');
}

function resultCells(row: ResultRow, group: string[]): Cells {
  const { index, rank, id, judgments, metrics, fields, rule_hits } = row;
  // Group paths distinguish a business label named "conflict" from the single conflict state.
  const decision = group.length ? group.slice(1).join('/') : undefined;
  const scores = metrics && Object.entries(metrics).map(([name, metric]) => {
    const value = metric.status === 'available' ? metric.value : 'unavailable';
    const coverage = metric.missing.length ? ` (coverage=${metric.coverage}, missing=${metric.missing.join(',')})` : '';
    return `${name}=${value}${coverage}`;
  }).join(', ');
  return { index, rank, id, decision, judgments: pairs(judgments), metrics: scores,
    hits: rule_hits?.join(',') || undefined, fields: fields && pairs(fields) };
}

function evaluationLines(result: ScoreReport | ComparisonReport, format: Format, showGate = true) {
  const lines = [showGate ? `${result.kind}: gate=${result.gate.status}` : `${result.kind}:`];
  const display = (value: number | null) => value === null ? 'unknown' : Number(value.toFixed(6));
  if (result.kind === 'score') {
    lines.push(`split=${result.split} total=${result.total} unverified=${result.unverified}`, pairs(result.counts));
    lines.push(...render(Object.entries(result.metrics).map(([metric, entry]) => ({
      metric, value: display(entry.value), denominator: entry.denominator, unknown: entry.unknown, coverage: display(entry.coverage),
    })), format));
    for (const row of result.cases) {
      if (row.status !== 'success') lines.push(`${row.id}: ${row.status} ${row.error_code ?? ''}`.trimEnd());
      if (Object.keys(row.blocked_by).length) lines.push(`${row.id}: blocked by ${pairs(row.blocked_by)}`);
    }
  } else {
    lines.push(`added=${result.added.join(',') || '-'} removed=${result.removed.join(',') || '-'}`);
    lines.push(...render(Object.entries(result.metrics).map(([metric, diff]) => ({
      metric, paired: diff.paired, baseline: display(diff.baseline), current: display(diff.current), delta: display(diff.delta),
      improved: diff.improved.join(',') || '-', regressed: diff.regressed.join(',') || '-',
      excluded: diff.excluded.map(({ id, reason }) => `${id}:${reason}`).join(',') || undefined,
    })), format));
  }
  for (const check of result.gate.checks) {
    lines.push(`${check.rule} ${check.metric}: ${check.status} (threshold=${check.threshold}, actual=${display(check.actual)})`);
  }
  return lines;
}

function linesFor(result: Report, format: Format): string[] {
  if ('kind' in result) {
    if (result.kind === 'score' || result.kind === 'comparison') return evaluationLines(result, format);
    const lines = [`${result.kind}: ${result.status}`];
    const { execution } = result;
    if (execution) {
      lines.push(`${execution.provider} / ${execution.model}  items=${execution.succeeded}/${execution.total} judgments=${execution.judgment_count} requests=${execution.requests.length}`);
      if (execution.record) lines.push(`Record: ${execution.record}`);
    }
    if (result.kind === 'predictions') {
      lines.push(...render(result.predictions.map(({ id, input_fingerprint: _hash, ...outcome }) => ({
        id, prediction: JSON.stringify(outcome),
      })), format));
    } else {
      lines.push(...evaluationLines(result.score, format, !result.comparison));
      if (result.comparison) lines.push(...evaluationLines(result.comparison, format));
    }
    return lines;
  }
  if ('error' in result) {
    const lines = [`${result.status}: ${result.error.code} — ${result.error.message}`];
    if ('plan' in result && result.plan) {
      const { target, required_fields } = result.plan;
      lines.push(`Target: ${target.provider} / ${target.model} (${target.endpoint})`, `Required: ${required_fields.join(', ')}`);
    }
    if ('execution' in result && result.execution) {
      const { total, succeeded, failures, not_started, cancelled } = result.execution;
      lines.push(`total=${total} succeeded=${succeeded} failed=${failures.length} cancelled=${cancelled} not_started=${not_started}`);
      lines.push(`judgments=${result.execution.judgment_count} requests=${result.execution.requests.length}`);
      lines.push(...render(failures.map(({ index, id, code }) => ({ index, id, error: code })), format));
      if (result.completed?.length) {
        lines.push('Completed judgments:', ...render(result.completed.map((row) => resultCells(row, [])), format));
      }
    }
    return lines;
  }
  if ('cases' in result) {
    const cases = result.cases.map(({ name, passed, differences }) => ({
      case: name, status: passed ? 'passed' : 'failed',
      differences: differences.map(({ path, expected, actual }) =>
        `${path}: expected ${JSON.stringify(expected)}, actual ${JSON.stringify(actual)}`).join('; ') || undefined,
    }));
    return [`Tests: total=${result.total} passed=${result.passed} failed=${result.failed}`, ...render(cases, format)];
  }
  if (result.source === 'preview') {
    const { target, total, requests, schedule } = result;
    return [
      `Preview: ${target.provider} / ${target.model}  total=${total} judgments=${result.judgment_count} requests=${requests.length}`,
      `Target: ${target.endpoint}`, `Required: ${result.required_fields.join(', ')}`,
      ...(result.image_fields ? [`Images${result.experimental_images ? ' (experimental)' : ''}: ${result.image_fields.join(', ')}`] : []),
      `Excluded: ${result.excluded_fields.join(', ') || '-'}`, `Schedule: ${pairs(schedule)}; context limit: ${result.context_limit}`,
      ...render(requests.map(({ index, indices, body }) => ({ index: indices?.join(',') ?? index, state: pairs(body.state), questions: pairs(body.questions) })), format),
    ];
  }
  const lines = [`${result.source}: ${result.status}  total=${result.total} completeness=${result.completeness}`];
  if (result.source === 'model') {
    const versions = new Set(result.requests.map(({ model }) => model ?? 'unknown'));
    lines.push(`${result.provider} / ${result.model}  actual=${[...versions].join(', ')}  succeeded=${result.succeeded} failed=${result.failures.length}`);
    lines.push(`judgments=${result.judgment_count} requests=${result.requests.length}`);
    if (result.record) lines.push(`Record: ${result.record}`);
  }
  if (result.source === 'replay') {
    const versions = result.actual_models.map((model) => model ?? 'unknown');
    lines.push(`${result.provider} / ${result.model}  actual=${versions.join(', ') || 'unknown'}`);
  }
  const groups: string[] = [];
  const rows: Cells[] = [];
  for (const [group, items] of buckets(result)) {
    if (group.length) groups.push(`${group.slice(1).join('/')}=${items.length}`);
    for (const row of items) rows.push(resultCells(row, group));
  }
  if (groups.length) lines.push(`Returned: ${groups.join(' ')}`);
  lines.push(...render(rows, format));
  if (result.status === 'partial') {
    const missing = result.source === 'model' ? result.failures : result.missing;
    lines.push(`Partial coverage: ${result.succeeded}/${result.total}`);
    lines.push(...render(missing.map((entry) => ({ index: entry.index, error: entry.code })), format));
  }
  return lines;
}

export type Presentation<T extends Report = Report> = T | { result: T; formatted: string };

export function present<T extends Report>(result: T, format: string): Presentation<T> {
  if (format !== 'table' && format !== 'text') return result;
  return { result, formatted: linesFor(result, format).map(clean).join('\n') };
}
