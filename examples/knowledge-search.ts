import { evaluateProbabilities, type ProbabilityPolicy } from '../src/core/probabilities.ts';

// Simulated answers to: Does this note help prevent overselling inventory?
const notes = [
  { id: 'Transaction isolation', judgments: { relevance: 0.63 } },
  { id: 'Git branches', judgments: { relevance: 0.12 } },
  { id: 'Atomic stock updates', judgments: { relevance: 0.97 } },
];
const sort = [{ field: 'relevance', order: 'desc' }] as const;
const rule = { field: 'relevance', acceptAtLeast: 0.7 };

function show(title: string, policy: ProbabilityPolicy) {
  const result = evaluateProbabilities(notes, policy);
  if (result.status === 'failed') throw new Error(result.error.message);

  const rows = 'groups' in result ? Object.values(result.groups).flat() : result.items;
  console.log(title);
  console.table(rows.map((item) => ({
    note: item.id,
    relevance: item.judgments.relevance,
    ...('decision' in item ? { decision: item.decision } : { rank: item.rank }),
  })));
}

show('Rank only', { sort });
show('Single threshold', { sort, rule });
show('Two thresholds, up to two accepted notes', {
  sort,
  rule: { ...rule, rejectAtMost: 0.3 },
  limits: { accepted: 2 },
});
