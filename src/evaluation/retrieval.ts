import type { CaseScore, Gold, MetricDefinition, Prediction } from './types.ts';

type Ranking = Extract<Prediction, { ranked_ids: readonly string[] }>;
type Reference = Extract<Gold, { relevant_ids: readonly string[] } | { relevance: unknown }>;

// A list of relevant IDs is exhaustive. A grade map is partial unless explicitly declared complete.
export function scoreRanking(row: CaseScore, gold: Reference, prediction: Ranking | undefined, definition: MetricDefinition) {
  const { k, relevance_threshold } = definition;
  const exhaustive = 'relevant_ids' in gold || gold.complete === true;
  const grades = new Map<string, number>('relevant_ids' in gold
    ? gold.relevant_ids.map((id) => [id, 1]) : Object.entries(gold.relevance));
  const threshold = 'relevant_ids' in gold ? 1 : relevance_threshold;
  const positives = [...grades.values()].filter((grade) => grade >= threshold).length;
  const { scores, blocked_by } = row;
  if (exhaustive && !positives) {
    row.kind = 'no_match';
    scores.no_match_accuracy = prediction ? Number(prediction.ranked_ids.length === 0) : null;
    return;
  }
  row.kind = 'retrieval';
  const grade = (id: string) => grades.get(id) ?? 0;
  const relevant = (id: string) => grade(id) >= threshold;
  const unknown = (ids: readonly string[]) => exhaustive ? [] : ids.filter((id) => !grades.has(id));

  function hit(ids: readonly string[] | undefined, key: string) {
    if (!ids) { scores[key] = null; return; }
    if (ids.some(relevant)) { scores[key] = 1; return; }
    const missing = unknown(ids);
    if (missing.length) blocked_by[key] = missing;
    scores[key] = missing.length || !positives ? null : 0;
  }

  const ranked = prediction?.ranked_ids;
  scores.mrr = null;
  if (ranked) {
    const first = ranked.findIndex(relevant);
    const before = unknown(first < 0 ? ranked : ranked.slice(0, first));
    if (before.length) blocked_by.mrr = before;
    else if (positives) scores.mrr = first < 0 ? 0 : 1 / (first + 1);
  }
  const ideal = exhaustive ? [...grades.values()].sort((a, b) => b - a) : [];
  // Linear gains, scaled to the best grade to avoid overflowing on large finite grades.
  const dcg = (values: number[]) => values.reduce((sum, value, i) => sum + (value / ideal[0]!) / Math.log2(i + 2), 0);
  for (const limit of k) {
    const top = ranked?.slice(0, limit);
    hit(top, `hit@${limit}`);
    if (prediction?.raw_ranked_ids) hit(prediction.raw_ranked_ids.slice(0, limit), `raw_hit@${limit}`);
    const missing = top ? unknown(top) : [];
    const hits = top?.filter(relevant).length ?? 0;
    if (missing.length) blocked_by[`precision@${limit}`] = missing;
    scores[`precision@${limit}`] = top && positives && !missing.length ? hits / limit : null;
    scores[`recall@${limit}`] = top && exhaustive ? hits / positives : null;
    scores[`ndcg@${limit}`] = top && exhaustive ? dcg(top.map(grade)) / dcg(ideal.slice(0, limit)) : null;
  }
}
