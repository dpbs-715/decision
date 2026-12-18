// Keep the query in context, never in the reusable question or recorded Recipe.
export const relevance = {
  type: 'probability',
  question: 'Does the candidate provide information that helps answer the query?',
  criteria: {
    true: 'The candidate gives a relevant fact, explanation or step that answers the query.',
    false: 'The candidate addresses a different issue, even if it shares terms with the query.',
  },
} as const;
