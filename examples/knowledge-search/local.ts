import type { Client } from '../../src/sdk/index.ts';
import input from './input.json' with { type: 'json' };

type Note = { id: string; title: string; summary: string };

// This belongs to the caller. The local search has no runtime dependency on Decision.
export function exactSearch(query: string, notes: readonly Note[]) {
  const term = query.trim().toLowerCase();
  if (!term) return [];
  return notes.filter(({ title }) => title.toLowerCase().includes(term)).map(({ id }) => id);
}

export async function search(query: string, notes: readonly Note[], client?: Pick<Client, 'rank'>) {
  const exact = exactSearch(query, notes);
  if (!client) return { exact, semantic: { status: 'unavailable' as const, reason: 'not_configured' } };
  try {
    const semantic = await client.rank(query, notes, {
      fields: ['title', 'summary'], idField: 'id', allowFields: ['context.query', 'item.title', 'item.summary'],
    });
    return { exact, semantic };
  } catch {
    // Do not turn a tool exception into a negative match or expose its diagnostic body.
    return { exact, semantic: { status: 'unavailable' as const, reason: 'tool_error' } };
  }
}

if (import.meta.main) {
  console.log(JSON.stringify(await search(process.argv[2] ?? 'Atomic stock updates', input.items)));
}
