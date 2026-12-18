import { failure } from '../core/result.ts';
import { builtIn, validSource, validateSecret, withEntry } from '../security/credentials.ts';
import { changeSettings } from './home.ts';
import { aliases, profiles } from './profiles.ts';

export function listCredentials() {
  const names = aliases();
  if (!Array.isArray(names)) return names;
  // Enumerating the native store would retrieve every password, not just aliases.
  return { status: 'success' as const, credentials: names.map((name) => ({ name, store: 'system' })) };
}

export function changeCredential(action: 'add' | 'update' | 'remove', name: string, secret?: string) {
  if (!validSource(name) || builtIn(name)) return failure('INVALID_ARGUMENTS', 'Use a lowercase alias other than env or env-file.');
  return changeSettings((save) => {
    const names = aliases();
    if (!Array.isArray(names)) return names;
    const index = new Set(names);
    if (action === 'remove') {
      const entries = profiles();
      if ('error' in entries) return entries;
      if ([...entries.values()].some((profile) => profile.auth === name)) {
        return failure('CREDENTIAL_IN_USE', 'Update or remove profiles using this credential first.');
      }
    }
    const result = withEntry(name, (entry) => {
      if (action === 'remove') {
        if (!entry.deleteCredential() && !index.has(name)) return failure('CREDENTIAL_NOT_FOUND', 'Credential not found.');
        index.delete(name);
      } else {
        const key = validateSecret(secret);
        if (typeof key !== 'string') return key;
        const exists = index.has(name) || entry.getPassword() !== null;
        if (action === 'add' && exists) return failure('CREDENTIAL_EXISTS', 'Use auth update to replace a credential.');
        if (action === 'update' && !exists) return failure('CREDENTIAL_NOT_FOUND', 'Use auth add to create a credential.');
        entry.setPassword(key);
        if (entry.getPassword() !== key) return failure('CREDENTIAL_UNVERIFIED', 'Could not verify the stored credential.');
        index.add(name);
      }
      return { status: 'success' as const, action, name, store: 'system' };
    });
    if (result.status === 'failed' || index.size === names.length) return result;
    try {
      save('auth.json', [...index].sort());
    } catch {
      // The secure operation already took effect. Do not retry it or claim it was rolled back.
      return failure('CREDENTIAL_INDEX_FAILED', action === 'remove'
        ? 'Credential removed but the alias index is stale. Repeat auth remove to clear the alias.'
        : 'Credential saved but not indexed. Use auth update to repair the index.');
    }
    return result;
  });
}
