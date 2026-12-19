import type { GateCheck, GateResult, Gates, MetricDiff, Metrics } from './types.ts';

export function assess(gates: Gates = {}, metrics: Metrics, comparisons?: Record<string, MetricDiff>): GateResult {
  const checks: GateCheck[] = [];
  for (const rule of ['minimum', 'min_coverage', 'max_drop', 'max_regressions'] as const) {
    for (const [metric, threshold] of Object.entries(gates[rule] ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
      const diff = comparisons?.[metric];
      const relative = rule === 'max_drop' || rule === 'max_regressions';
      let actual: number | null;
      if (relative) {
        // A shared subset can explain a change, but cannot certify the original baseline.
        actual = !diff || diff.delta === null || diff.excluded.length ? null
          : rule === 'max_drop' ? Math.max(0, -diff.delta) : diff.regressed.length;
      } else {
        actual = (rule === 'minimum' ? metrics[metric]?.value : metrics[metric]?.coverage) ?? null;
      }
      let status: GateCheck['status'] = 'passed';
      if (actual === null) status = 'inconclusive';
      else if (relative ? actual > threshold : actual < threshold) status = 'failed';
      else if (rule === 'minimum' && metric !== 'execution_coverage') {
        // Abstentions are outside answered_accuracy by definition. Other unscored inputs need an explicit allowance.
        const incomplete = metric !== 'answered_accuracy' && metrics[metric]!.unknown > 0;
        if (metrics.execution_coverage?.value !== 1 || (incomplete && gates.min_coverage?.[metric] === undefined)) {
          status = 'inconclusive';
        }
      }
      checks.push({ rule, metric, threshold, actual, status });
    }
  }
  const status = !checks.length ? 'not_configured' : checks.some((check) => check.status === 'failed') ? 'failed'
    : checks.some((check) => check.status === 'inconclusive') ? 'inconclusive' : 'passed';
  return { status, checks };
}
