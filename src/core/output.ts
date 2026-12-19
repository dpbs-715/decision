import { failure, type Failure } from './result.ts';
import { decisions, type Decision, type Groups, type Output, type Policy, type ResultRow, type SortKey, type Source } from './types.ts';

type Project = (rows: ResultRow[]) => Output;
type Counts = Readonly<Record<string, number>>;
const singleStates = ['uncertain', 'conflict', 'no_match'] as const;

function numberAt(row: ResultRow, field: string) {
  const value = Object.hasOwn(row.judgments, field) ? row.judgments[field] : row.metrics?.[field]?.value;
  return typeof value === 'number' ? value : undefined;
}

function checkCounts(counts: Counts, keys: readonly string[]) {
  return Object.entries(counts).every(([key, n]) => keys.includes(key) && Number.isSafeInteger(n) && n >= 0);
}

export function sortRows(rows: ResultRow[], sort: readonly SortKey[]) {
  return rows.toSorted((left, right) => {
    for (const { field, order } of sort) {
      const a = numberAt(left, field);
      const b = numberAt(right, field);
      if (a === b) continue;
      if (a === undefined) return 1;
      if (b === undefined) return -1;
      return order === 'asc' ? a - b : b - a;
    }
    return left.index - right.index;
  });
}

export function compileOutput({ decision, output }: Policy, fields: ReadonlyMap<string, Source>, hostDecision = false): Project | Failure {
  const { sort = [], limits = {} } = output ?? {};
  for (const { field } of sort) {
    if (!fields.has(field)) return failure('UNKNOWN_JUDGMENT', `Unknown sort field "${field}".`);
    if (fields.get(field)!.type === 'choice') return failure('INVALID_SORT', 'Sort fields must be numeric.');
  }
  function order(rows: ResultRow[], limit?: number) {
    if (!sort.length) return rows.slice(0, limit);
    const sorted = sortRows(rows, sort);
    return sorted.slice(0, limit).map((row, i) => ({ ...row, rank: i + 1 }));
  }

  function group(rows: ResultRow[], state: (row: ResultRow) => Decision, counts: Counts): Groups {
    const groups: Groups = { accepted: [], uncertain: [], rejected: [] };
    for (const row of rows) groups[state(row)].push(row);
    for (const key of decisions) groups[key] = order(groups[key], counts[key]);
    return groups;
  }

  if (!decision && !hostDecision) {
    if (output?.limits) return failure('INVALID_RECIPE', 'Group limits require a decision.');
    return (rows) => ({ items: order(rows) });
  }
  const invalid = failure('INVALID_LIMIT', 'Use nonnegative integer limits for declared groups only.');
  if (!decision || decision.mode === 'boolean') {
    if (!checkCounts(limits as Counts, decisions)) return invalid;
    return (rows) => ({ groups: group(rows, (row) => row.decision as Decision, limits as Counts) });
  }

  const labels = new Set(decision.rules.map(({ label }) => label));
  if (decision.mode === 'multiple') {
    const counts = new Map<string, Counts>();
    for (const [label, limit] of Object.entries(limits)) {
      if (!labels.has(label) || typeof limit === 'number' || !checkCounts(limit, decisions)) return invalid;
      counts.set(label, limit);
    }
    return (rows) => ({
      multiple: Object.fromEntries([...labels].map((label) => [label, group(rows, (row) => {
        const verdict = row.decision!;
        if (typeof verdict !== 'object' || !('labels' in verdict)) throw new Error('Expected multiple labels.');
        return verdict.labels[label]!;
      }, counts.get(label) ?? {})])),
    });
  }

  if (decision.default) labels.add(decision.default);
  const { matched = {}, ...states } = limits;
  if (typeof matched === 'number' || !checkCounts(matched, [...labels]) || !checkCounts(states as Counts, singleStates)) {
    return invalid;
  }
  return (rows) => {
    const byLabel = new Map([...labels].map((label) => [label, [] as ResultRow[]]));
    const other: Record<(typeof singleStates)[number], ResultRow[]> = { uncertain: [], conflict: [], no_match: [] };
    for (const row of rows) {
      const verdict = row.decision!;
      if (typeof verdict !== 'object' || !('status' in verdict)) throw new Error('Expected a single verdict.');
      if (verdict.status === 'matched') byLabel.get(verdict.label)!.push(row);
      else other[verdict.status].push(row);
    }
    for (const state of singleStates) other[state] = order(other[state], (states as Counts)[state]);
    const buckets = Object.fromEntries([...byLabel].map(([label, bucket]) => [
      label, order(bucket, Object.hasOwn(matched, label) ? matched[label] : undefined),
    ]));
    return { single: { matched: buckets, ...other } };
  };
}
