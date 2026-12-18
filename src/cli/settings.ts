import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { changeCredential, listCredentials } from '../config/auth.ts';
import { changeProfile, inspectProfiles } from '../config/profiles.ts';
import { validName } from '../config/home.ts';
import { failure, type Failure } from '../core/result.ts';
import { builtIn, resolveCredential, validSource, validateSecret } from '../security/credentials.ts';

const invalid = () => failure('INVALID_ARGUMENTS', 'Invalid settings command. See --help. Never put API keys in arguments.');

async function prompt(): Promise<string | Failure> {
  if (!process.stdin.isTTY) return failure('SECRET_INPUT_REQUIRED', 'Use a terminal, --stdin, --from-env or --from-env-file.');
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const input = createInterface({ input: process.stdin, output: muted, terminal: true, historySize: 0 });
  process.stderr.write('TypeSafe API key (hidden): ');
  try {
    return await new Promise<string | Failure>((resolve) => {
      input.once('close', () => resolve(failure('CANCELLED', 'Credential entry cancelled.')));
      input.once('SIGINT', () => input.close());
      input.question('', (value) => resolve(validateSecret(value)));
    });
  } finally {
    input.close();
    process.stderr.write('\n');
  }
}

async function secretInput(source?: string): Promise<string | Failure> {
  if (source === 'from-env') return resolveCredential('env');
  if (source === 'from-env-file') return resolveCredential('env-file');
  if (!source || process.stdin.isTTY) return prompt();
  let value = '';
  for await (const chunk of process.stdin) {
    value += chunk.toString('utf8');
    if (value.length > 8194) return failure('INVALID_CREDENTIAL', 'Expected one API key on stdin.');
  }
  return validateSecret(value);
}

export async function authCommand(args: string[]) {
  const [action, name, ...flags] = args;
  if (action === 'list' && args.length === 1) return listCredentials();
  if (!validSource(name) || builtIn(name)) return invalid();
  if (action === 'remove' && !flags.length) return changeCredential(action, name);
  if (action !== 'add' && action !== 'update') return invalid();
  if (flags.length > 1 || (flags[0] && !['--stdin', '--from-env', '--from-env-file'].includes(flags[0]))) return invalid();
  const secret = await secretInput(flags[0]?.slice(2));
  return typeof secret === 'string' ? changeCredential(action, name, secret) : secret;
}

const option = { type: 'string', multiple: true } as const;
export function profileCommand(args: string[]) {
  const [action, name, ...flags] = args;
  if ((action === 'list' || action === 'current') && args.length === 1) return inspectProfiles(action);
  if (!validName(name)) return invalid();
  if (action === 'show' && !flags.length) return inspectProfiles(action, name);
  if ((action === 'use' || action === 'remove') && !flags.length) return changeProfile(action, name, {});
  if (action !== 'add' && action !== 'update') return invalid();
  let parsed;
  try {
    parsed = parseArgs({ args: flags, options: { model: option, auth: option, 'limit-fields': option } });
  } catch {
    return invalid();
  }
  const { values } = parsed;
  if (!Object.keys(values).length || Object.values(values).some((value) => value.length !== 1 || !value[0])) return invalid();
  const model = values.model?.[0];
  const auth = values.auth?.[0];
  const limits = values['limit-fields']?.[0];
  if (action === 'add' && !model) return invalid();
  return changeProfile(action, name, {
    ...(model && { model }), ...(auth && { auth }),
    ...(limits && { allowedFields: limits.split(',').map((field) => field.trim()) }),
  });
}
