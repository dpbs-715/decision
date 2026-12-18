import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { failure, type Failure } from '../core/result.ts';
import { fieldPaths, isRow, own } from '../security/fields.ts';
import { metadata, validName } from './home.ts';

export interface Project { root?: string }
export const noProject = () => failure('PROJECT_NOT_FOUND', 'Select a project root with an existing .decision directory.');

// Discover from the caller, not from a recipe, input document or registered source.
export function discoverProject(explicit?: string): Project | Failure {
  try {
    if (explicit !== undefined && !explicit.trim()) return noProject();
    const home = homedir();
    const userRoot = lstatSync(home, { throwIfNoEntry: false }) ? realpathSync(home) : resolve(home);
    let root = realpathSync(explicit ?? process.cwd());
    while (root !== userRoot) {
      const marker = lstatSync(join(root, '.decision'), { throwIfNoEntry: false });
      if (marker) {
        if (!marker.isDirectory()) return failure('INVALID_PROJECT', 'The .decision anchor must be a directory, not a link or file.');
        return { root };
      }
      if (explicit !== undefined || lstatSync(join(root, '.git'), { throwIfNoEntry: false })) break;
      const parent = dirname(root);
      if (parent === root) break;
      root = parent;
    }
    return explicit === undefined ? {} : noProject();
  } catch (error) {
    if (error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR'].includes(String(error.code))) return noProject();
    return failure('INVALID_PROJECT', 'Could not inspect the project directory.');
  }
}

export interface ProjectPolicy { profile?: string; allowedFields?: string[] }

// A repository can distribute recipes, but only the user's exact canonical root binding is trusted.
export function projectPolicy(project: Project): ProjectPolicy | Failure {
  if (!project.root) return {};
  const doc = metadata('projects.json', {});
  if (doc.status === 'failed') return doc;
  const invalid = () => failure('INVALID_CONFIG', 'Invalid project binding in ~/.decision/projects.json.');
  if (!isRow(doc.value)) return invalid();
  const entry = own(doc.value, project.root);
  if (entry === undefined) return {};
  if (!isRow(entry) || Object.keys(entry).some((key) => key !== 'profile' && key !== 'allowedFields')) return invalid();
  const { profile, allowedFields } = entry;
  if ((profile !== undefined && !validName(profile)) || (allowedFields !== undefined && !fieldPaths(allowedFields))) return invalid();
  return { ...(profile && { profile }), ...(allowedFields && { allowedFields }) };
}
