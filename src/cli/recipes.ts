import { parseArgs } from 'node:util';
import { discoverProject } from '../config/project.ts';
import { failure } from '../core/result.ts';
import { changeRecipe, inspectRecipe, listRecipes } from '../recipes/registry.ts';

const text = { type: 'string', multiple: true } as const;
const invalid = () => failure('INVALID_ARGUMENTS', 'Check the recipe action, scope, source path and options. See --help.');

export function recipeCommand(args: string[]) {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      project: text, scope: text, name: text, mode: text, 'include-tests': { type: 'boolean', multiple: true },
    } });
  } catch {
    return invalid();
  }
  const { values, positionals: [action, target, source] } = parsed;
  if (Object.values(values).some((entries) => entries.length !== 1 || !entries[0])) return invalid();
  const scope = values.scope?.[0];
  const mode = values.mode?.[0];
  const name = values.name?.[0];
  const includeTests = Boolean(values['include-tests']);
  if ((scope !== undefined && scope !== 'global' && scope !== 'project') ||
      (mode !== undefined && mode !== 'link' && mode !== 'copy') ||
      (name && action !== 'add') || ((mode || includeTests) && action !== 'add' && action !== 'update') ||
      parsed.positionals.length !== (action === 'list' ? 1 : action === 'update' ? 3 : 2)) return invalid();
  const project = discoverProject(values.project?.[0]);
  if ('error' in project) return project;
  if (action === 'list') return listRecipes(project, scope);
  if (!target || target === '-') return invalid();
  if (action === 'show' || action === 'validate') {
    if (scope) return invalid();
    const result = inspectRecipe(target, project);
    if (result.status === 'failed' || action === 'show') return result;
    const { recipe: _definition, ...summary } = result;
    return summary;
  }
  if (action !== 'add' && action !== 'update' && action !== 'remove') return invalid();
  if (action === 'update' && (!source || source === '-')) return invalid();
  return changeRecipe(project, action, target, source, {
    ...(scope && { scope }), ...(mode && { mode }), ...(name && { name }), includeTests,
  });
}
