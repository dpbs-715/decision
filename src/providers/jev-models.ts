export const origin = 'https://api.typesafe.ai';
export const endpoint = `${origin}/v1/systemone`;
const models = new Set(['jev-1.13.0', 'jev-1.14.0', 'jev-1.16.0', 'jev-latest', 'jev-preview']);
export const supportedModel = (model: string) => models.has(model);
