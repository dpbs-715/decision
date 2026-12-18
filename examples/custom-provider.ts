import { Client, type Provider } from '../src/sdk/index.ts';

// A deterministic fixture, not a model. A real host would call its own service with the supplied signal.
const provider: Provider = {
  name: 'local-fixture',
  models: ['demo-v1'],
  capabilities: ['probability'],
  async execute({ model, state, questions }, { signal }) {
    signal.throwIfAborted();
    const value = state.title === 'Delayed search' ? 0.91 : 0.15;
    const answers = Object.fromEntries(Object.keys(questions).map((key) => [key, { value }]));
    return { status: 'success', model, answers };
  },
};

const client = new Client({ model: 'demo-v1', provider, allowedFields: ['item.title'] });
const result = await client.check('Does the title describe a delay?', [
  { id: 'A', title: 'Delayed search', path: 'issues/a.md' },
  { id: 'B', title: 'Update the help page', path: 'issues/b.md' },
], { fields: ['title'], idField: 'id', allowFields: ['item.title'], threshold: 0.7 });

if ('groups' in result) {
  console.log(result.groups.accepted.map((row) => row.id)); // ['A']
} else if ('error' in result) {
  console.error(result.error.code);
  process.exitCode = 1;
}
