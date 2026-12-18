export interface Difference {
  path: string;
  expected: unknown;
  actual: unknown;
}

// Objects select public fields. Arrays assert both size and order.
export function compare(expected: object, actual: object, tolerance: number): Difference[] {
  const differences: Difference[] = [];

  function match(want: unknown, got: unknown, path: string, epsilon = 0) {
    if (want === got) return;
    if (typeof want === 'number' && typeof got === 'number' && Math.abs(want - got) <= epsilon) return;
    if (Array.isArray(want) && Array.isArray(got)) {
      match(want.length, got.length, `${path}.length`);
      want.forEach((value, i) => match(value, got[i], `${path}[${i}]`));
      return;
    }
    if (want && typeof want === 'object' && !Array.isArray(want)) {
      for (const [key, value] of Object.entries(want)) {
        const field = got && typeof got === 'object' && Object.hasOwn(got, key)
          ? (got as Record<string, unknown>)[key] : undefined;
        const approximate = path.endsWith('judgments') ||
          (/(^|\.)metrics\.[^.]+$/.test(path) && ['value', 'coverage', 'denominator'].includes(key));
        match(value, field, path ? `${path}.${key}` : key, approximate ? tolerance : 0);
      }
      return;
    }
    differences.push({ path, expected: want, actual: got ?? null });
  }

  match(expected, actual, '');
  return differences;
}
