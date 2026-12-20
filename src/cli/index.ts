#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { failure } from '../core/result.ts';
import { offline } from './offline.ts';
import { evaluateCommand } from './evaluation.ts';
import { recipeCommand } from './recipes.ts';
import { isLiveCommand, live } from './live.ts';
import { authCommand, profileCommand } from './settings.ts';

const usage = `Usage:
  decision --help | -h
  decision --version | -v
  decision simulate <recipe> --input <file|->
  decision test <recipe> [--cases <file|->]
  decision replay <evidence.jsonl> [--recipe <recipe>] [--allow-partial]

Evaluation:
  decision eval run <recipe> --dataset <file> (--preview | --execute --record <file>)
  decision eval <recipe> --dataset <file> [--gold <file>] (--preview | --execute) [--baseline <file>]
  decision eval [score] (--predictions <file> | --evidence <file>) --gold <file> [--dataset <file>]
  decision eval compare [baseline.json] <current.json> [--baseline <file>]
  Saved inputs, score and compare are offline. Use --recipe and --allow-partial only with --evidence.
  --candidates <file> supplies shared dataset items. With a dataset, --gold is optional.
  Model evaluation accepts --prediction ranking|decision|choice|labels|score and the scheduling options below.
  Use --config <file> and --require-pass for scoring and comparison. eval run also accepts --record-dir.

Recipe registry:
  decision recipe add <path> [--name <alias>] [--scope project|global] [--mode link|copy] [--include-tests]
  decision recipe update <name> <path> [--mode link|copy] [--include-tests]
  decision recipe list [--scope project|global]
  decision recipe show|validate <recipe>
  decision recipe remove <name>

User settings:
  decision auth add|update <alias> [--stdin | --from-env | --from-env-file]
  decision auth list
  decision auth remove <alias>
  decision profile add <name> --model <id> [--auth <source>] [--limit-fields <paths>]
  decision profile update <name> [--model <id>] [--auth <source>] [--limit-fields <paths>]
  decision profile list|current
  decision profile show|use|remove <name>

Offline export: append --export-recipe <new.yaml|new.json> to a model command.
Use definition options only, without --input, model, permissions, --preview or --execute.
The rank query becomes context.query and can be omitted for export.

Otherwise, model commands require --input <file|-> and --preview or --execute.
Select --model <id>, --profile <name>, or a user-approved project or global default:
  decision run <recipe>
  decision ask <questions-file>
  decision check <question> [--yes <criterion> --no <criterion>]
  decision choose <question> --options <names> [--exists <question>]
  decision score <question> --level <lowest> --level <next> ...
  decision classify --labels <names>
  decision rank <query>

Use a JSON or YAML file, ./directory, or a registered name (project:name or global:name).
--project <root> selects an existing project with a .decision directory.
Project registrations default to link; --scope global defaults to copy.
For directories, test reads the companion tests file unless --cases is given.
Use - to read JSON or YAML input or test cases from stdin (up to 32 MiB).
Shortcuts accept strings, .txt or .jsonl files, records, or homogeneous arrays. Authorize item.text
for strings, item.image for direct image descriptors. Structured items require --fields or --image-fields;
ask and run use their state bindings. Jev image support is experimental (still PNG/JPEG only).

Only --execute can call TypeSafe. A credential never grants permission to send fields.
  --profile <name>       Select a named model and credential source
  --auth <source>        With --model: env (default), env-file (~/.decision/.env), or a system alias
  --fields <names>       Select comma-separated text fields for structured shortcuts
  --image-fields <names> Select image fields for structured shortcuts
  --allow-images <paths> Explicitly permit image fields in addition to --allow-fields
  --allow-image-file <path>  Approve one local file per flag, resolved from the working directory
  --criteria <file>      JSON/YAML criteria instead of inline criteria (check, choose, score, classify)
  --threshold <number>   Accept at or above this value (check, score, classify, rank)
  --accept <n> --reject <n>  Inclusive upper and lower cutoffs instead of --threshold
  --allow-fields <paths> Comma-separated permissions, e.g. context.query,item.title
  --id-field <name>      Local unique string ID (never sent)
  --return-fields <names>  Local scalar fields to attach to results
  --record <file>        Exclusively create a JSONL evidence file before execution
  --record-dir <dir>     Generate a unique file in an existing directory instead
  --best-effort          Return successful items if some fail
  --batch-size <n|auto>  Jev candidates per request (default: 1); identical scalar bindings only
  --token-rate-limit <n> Estimated input tokens per second for native batches, including retries
  --concurrency <n|auto> Concurrent items or native batches, 1–32 (default: 1)
                         Auto limits (batch / workers): up to 100 items 30/4, up to 300 50/8, above 300 100/16.
                         Each auto option is independent. Check the resolved schedule with --preview.
  --rate-limit <n>       Requests per second, including retries
  --timeout <duration>   Per-attempt timeout, e.g. 500ms or 10s (default: 10s)
  --deadline <duration>  Total execution budget including waits, e.g. 2m
  --format <format>      json (default), table, text; model execution also supports jsonl
  --stream               Emit JSONL items early; requires --best-effort --format jsonl
  --order <order>        Stream in completion order (default) or input order
  --retries <0|1|2>      Extra attempts for safe failures only (default: 2)`;

async function dispatch(args: string[]) {
  if (args[0] === 'eval') return evaluateCommand(args.slice(1));
  if (args[0] === 'recipe') return recipeCommand(args.slice(1));
  if (args[0] === 'auth') return authCommand(args.slice(1));
  if (args[0] === 'profile') return profileCommand(args.slice(1));
  return isLiveCommand(args[0]) ? live(args) : offline(args);
}

// A closed pipe also emits an error event after the write callback rejects.
process.stdout.on('error', () => { process.exitCode = 1; });
const args = process.argv.slice(2);
if (args.length === 1 && (args[0] === '--version' || args[0] === '-v')) {
  console.log(JSON.parse(readFileSync(findPackageJSON(import.meta.url)!, 'utf8')).version);
} else if (args.includes('--help') || args.includes('-h')) {
  console.log(usage);
} else {
  try {
    const response = await dispatch(args);
    const result = 'formatted' in response ? response.result : response;
    console.log('formatted' in response ? response.formatted : JSON.stringify(result));
    if (result.status === 'failed') {
      const { code } = result.error;
      if (code === 'CANCELLED') process.exitCode = 130;
      else if (['NOT_AUTHORIZED', 'MISSING_CREDENTIAL', 'ACCESS_DENIED', 'UNSAFE_CREDENTIAL_FILE',
        'SECURE_STORE_UNAVAILABLE', 'INVALID_CREDENTIAL'].includes(code)) process.exitCode = 4;
      else if ('execution' in result || ['CONFIG_WRITE_FAILED', 'CREDENTIAL_INDEX_FAILED', 'CREDENTIAL_UNVERIFIED', 'EXPORT_FAILED'].includes(code)) {
        process.exitCode = 1;
      } else process.exitCode = 2;
    } else if (result.status === 'timed_out') process.exitCode = 5;
    else if (result.status === 'cancelled') process.exitCode = 130;
    else if (result.status === 'partial') process.exitCode = 3;
    else if ('failed' in result && result.failed > 0) process.exitCode = 1;
    else if ('gate' in result && args.includes('--require-pass') && result.gate.status !== 'passed') {
      process.exitCode = result.gate.status === 'not_configured' ? 2 : 6;
    }
  } catch {
    console.log(JSON.stringify(failure('INTERNAL_ERROR', 'Unexpected command failure.')));
    process.exitCode = 1;
  }
}
