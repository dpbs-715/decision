import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { Client, scoreDataset, type EvaluationDataset, type Gold, type Prediction, type Provider } from '../../src/sdk/index.ts';

// Deterministic fixtures exercise the evaluation pipeline, not the quality of a model.
const provider: Provider = {
  name: 'local-fixture', models: ['demo-v1'], capabilities: ['probability'],
  async execute({ state: { question, title } }) {
    const match = String(question).includes('overselling') ? title === 'Atomic stock updates'
      : String(question).includes('Git') && title === 'Git branches';
    return { status: 'success', answers: { q0: { value: match ? 0.9 : 0.1 } } };
  },
};

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
const records = (file: string) => read(file).trim().split('\n').map((line) => JSON.parse(line));
const dataset: EvaluationDataset = {
  ...parse(read('dataset.yaml')), items: JSON.parse(read('../knowledge-search/input.json')).items,
};
const gold: Gold[] = records('gold.jsonl');
const predictions: Prediction[] = records('baseline.jsonl');
const baseline = scoreDataset(dataset, predictions, gold);
if (baseline.status === 'failed') throw new Error(baseline.error.code);

const client = new Client({ model: 'demo-v1', provider });
const record = process.argv[2];
const report = await client.evaluate(parse(read('../knowledge-search/recipe.yaml')), dataset, {
  allowFields: ['context.query', 'item.title', 'item.summary'],
  gold, baseline, scoring: parse(read('gates.yaml')), ...(record && { record }),
});
console.log(JSON.stringify(report));
if (report.status !== 'success' || report.gate.status !== 'passed') process.exitCode = 1;
