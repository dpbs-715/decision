import { failure, type Failure } from '../core/result.ts';
import { supportedModel } from '../providers/jev-models.ts';
import type { ClientConfig } from '../runtime/types.ts';
import { builtIn, resolveCredential, validSource } from '../security/credentials.ts';
import { fieldPaths, isRow } from '../security/fields.ts';
import { changeSettings, metadata, validName } from './home.ts';
import { projectPolicy, type Project } from './project.ts';

export interface Profile {
  model: string;
  auth: string;
  current?: true;
  allowedFields?: string[];
}
const invalid = () => failure('INVALID_PROFILE', 'Expected a supported model, credential reference and optional field limits.');
const missing = () => failure('PROFILE_NOT_FOUND', 'No profile with that name exists.');

function parseProfile(value: unknown): Profile | Failure {
  if (!isRow(value) || Object.keys(value).some((key) => !['model', 'auth', 'current', 'allowedFields'].includes(key))) {
    return invalid();
  }
  const { model, auth = 'env', current, allowedFields } = value;
  if (typeof model !== 'string' || !supportedModel(model) || !validSource(auth) ||
      (current !== undefined && current !== true) || (allowedFields !== undefined && !fieldPaths(allowedFields))) return invalid();
  return { model, auth, ...(current && { current }), ...(allowedFields && { allowedFields }) };
}

export function profiles(only?: string): Map<string, Profile> | Failure {
  const document = metadata('profiles.json', {});
  if (document.status === 'failed') return document;
  if (!isRow(document.value)) return invalid();
  const entries = new Map<string, Profile>();
  let hasCurrent = false;
  for (const [name, value] of Object.entries(document.value)) {
    if (only !== undefined && name !== only) continue;
    if (!validName(name)) return invalid();
    const profile = parseProfile(value);
    if ('error' in profile) return profile;
    if (profile.current && hasCurrent) return failure('INVALID_PROFILE', 'More than one default profile is configured.');
    if (profile.current) hasCurrent = true;
    entries.set(name, profile);
  }
  return entries;
}

export function aliases(): string[] | Failure {
  const document = metadata('auth.json', []);
  if (document.status === 'failed') return document;
  const names = document.value;
  if (!Array.isArray(names) || !names.every((name) => validSource(name) && !builtIn(name)) || new Set(names).size !== names.length) {
    return failure('INVALID_CONFIG', 'Invalid credential alias index.');
  }
  return names;
}

export function selectConfig(selection: { model?: string; profile?: string; auth?: string }, project: Project = {}): ClientConfig | Failure {
  const binding = projectPolicy(project);
  if ('error' in binding) return binding;
  let selected: Profile;
  if (selection.model !== undefined) {
    if (selection.profile !== undefined) return failure('INVALID_ARGUMENTS', 'Choose either a model or a profile.');
    const auth = selection.auth ?? 'env';
    if (!validSource(auth)) return invalid();
    selected = { model: selection.model, auth };
  } else {
    if (selection.auth !== undefined) return failure('INVALID_ARGUMENTS', 'An explicit --auth requires --model.');
    const name = selection.profile ?? binding.profile;
    const entries = profiles(name);
    if ('error' in entries) return entries;
    const profile = name === undefined
      ? [...entries.values()].find((entry) => entry.current) : entries.get(name);
    if (!profile) return name === undefined
      ? failure('PROFILE_REQUIRED', 'Select --model or --profile, or set a default with profile use.') : missing();
    selected = profile;
  }

  const policy = metadata('permissions.json', { allowedFields: undefined });
  if (policy.status === 'failed') return policy;
  const limits = policy.value;
  if (!isRow(limits) || Object.keys(limits).length !== 1 || !Object.hasOwn(limits, 'allowedFields') ||
      (limits.allowedFields !== undefined && !fieldPaths(limits.allowedFields))) {
    return failure('INVALID_CONFIG', 'Expected allowedFields in ~/.decision/permissions.json.');
  }
  let allowedFields = limits.allowedFields;
  for (const ceiling of [binding.allowedFields, selected.allowedFields]) {
    if (ceiling) allowedFields = allowedFields?.filter((field) => ceiling.includes(field)) ?? ceiling;
  }
  return {
    model: selected.model, apiKey: () => resolveCredential(selected.auth),
    ...(allowedFields && { allowedFields }),
  };
}

export function inspectProfiles(action: 'list' | 'current' | 'show', name?: string) {
  const entries = profiles(action === 'show' ? name : undefined);
  if ('error' in entries) return entries;
  const list = [...entries].map(([name, entry]) => ({ name, ...entry }));
  if (action === 'list') return { status: 'success' as const, profiles: list };
  if (action === 'show' && !list.length) return missing();
  return { status: 'success' as const, profile: action === 'show' ? list[0]! : list.find((entry) => entry.current) ?? null };
}

export function changeProfile(action: 'add' | 'update' | 'use' | 'remove', name: string, patch: Partial<Omit<Profile, 'current'>>) {
  if (!validName(name)) return failure('INVALID_ARGUMENTS', 'Use a profile name starting with a letter.');
  return changeSettings((save) => {
    const entries = profiles();
    if ('error' in entries) return entries;
    const previous = entries.get(name);
    if (action === 'add' && previous) return failure('PROFILE_EXISTS', 'Use profile update to edit an existing profile.');
    if (action !== 'add' && !previous) return missing();
    if (action === 'remove') {
      entries.delete(name);
    } else if (action === 'use') {
      for (const profile of entries.values()) delete profile.current;
      previous!.current = true;
    } else {
      const next = parseProfile({ ...previous, ...patch });
      if ('error' in next) return next;
      if (patch.auth && !builtIn(next.auth)) {
        const names = aliases();
        if (!Array.isArray(names)) return names;
        if (!names.includes(next.auth)) return failure('CREDENTIAL_NOT_FOUND', 'Register this alias with auth add first.');
      }
      entries.set(name, next);
    }
    save('profiles.json', Object.fromEntries(entries));
    return { status: 'success' as const, action, profile: action === 'remove' ? { name } : { name, ...entries.get(name)! } };
  });
}
