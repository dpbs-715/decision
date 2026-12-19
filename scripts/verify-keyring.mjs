// Opt-in only. Exercise the native store with an isolated home, one random alias and synthetic values.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os, { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

if (process.argv.length !== 3 || process.argv[2] !== '--temporary-entry') {
  console.error('This check writes to the OS credential store. Pass --temporary-entry to approve it.');
  process.exit(2);
}
const home = mkdtempSync(join(tmpdir(), 'decision-vault-'));
// macOS Keychain needs the real login environment. Redirect only Decision's Node home lookup.
os.homedir = () => home;
syncBuiltinESMExports();
delete process.env.TYPESAFE_API_KEY;
const alias = `test-${randomUUID()}`;
let stage = 'initialize';
let cleanup = 'not needed';
try {
  if (homedir() !== home) throw Error();
  const { changeCredential, listCredentials } = await import('../dist/src/config/auth.js');
  const { resolveCredential } = await import('../dist/src/security/credentials.js');
  const missing = () => resolveCredential(alias)?.error?.code === 'MISSING_CREDENTIAL';
  stage = 'check unused alias';
  if (!missing()) throw Error();
  const first = randomUUID();
  const second = randomUUID();
  try {
    stage = 'create';
    const added = changeCredential('add', alias, first);
    if (added.status !== 'success') { stage = `create: ${added.error.code}`; throw Error(); }
    stage = 'read';
    if (resolveCredential(alias) !== first || listCredentials().credentials?.[0]?.name !== alias) throw Error();
    stage = 'update';
    if (changeCredential('update', alias, second).status !== 'success' || resolveCredential(alias) !== second) throw Error();
    stage = 'remove';
    if (changeCredential('remove', alias).status !== 'success') throw Error();
    stage = 'verify removal and no fallback';
    process.env.TYPESAFE_API_KEY = randomUUID();
    if (!missing() || listCredentials().credentials?.length !== 0) throw Error();
  } finally {
    // Never delete an entry whose value is not one of our two generated markers.
    const remaining = resolveCredential(alias);
    if (remaining === first || remaining === second) changeCredential('remove', alias);
    cleanup = missing() ? 'verified' : 'unconfirmed';
    if (cleanup !== 'verified') throw Error();
  }
  console.log(JSON.stringify({ platform: process.platform, keyring: 'passed', cleanup }));
} catch {
  console.error(JSON.stringify({ platform: process.platform, keyring: 'failed', stage, cleanup,
    ...(cleanup === 'unconfirmed' && { temporaryAlias: alias }) }));
  process.exitCode = 1;
} finally {
  rmSync(home, { recursive: true, force: true });
}
