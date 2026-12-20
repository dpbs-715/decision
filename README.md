# Decision

**English** · [Simplified Chinese](./docs/README.zh-CN.md)

Decision helps developers and AI agents turn model judgments into decisions they can test and change locally.

**The model makes a judgment. Your rules decide what it means. Your application takes action.** Start with a single question, then save the criteria and rules you trust in a reusable **Recipe**.

> **Decision 1.1.** The CLI and SDK support [TypeSafe Jev](https://docs.typesafe.ai/) text judgments with optional native batching and automatic concurrency, plus experimental image inputs. `--preview`, `simulate`, `test`, `replay`, `eval score`, and `eval compare` work offline.

## Install

Use Node.js 24 or newer. Install the CLI globally and preview a request without an API key:

```sh
npm install -g @decision-cli/decision
decision --help
printf '%s\n' '"The search API takes eight seconds."' | \
  decision check 'Is the response slow?' --input - --preview \
    --model jev-1.16.0 --allow-fields item.text
```

For the SDK, install `npm install @decision-cli/decision` in your project. The examples below that use `pnpm -s decision` or `examples/` assume a source checkout. With the global CLI, use `decision` directly and provide your own files.

## Agent skill

The [Decision skill](./skills/decision/SKILL.md) guides agents through offline rule tests, request previews, authorized execution, replay and evaluation. Compatible agents can discover it in this checkout via `.agents/skills/decision`. To vendor it elsewhere, copy or sync the entire `skills/decision/` directory from a pinned Git revision or from `node_modules/@decision-cli/decision/skills/decision/` in an installed 1.1+ package. The package does not register the skill automatically. Run the CLI from your project, not the vendor directory.

## Try it offline

From the repository root, run the example with Node.js 24. It needs no package installation, API key, or network access.

```sh
node examples/knowledge-search.ts
```

Suppose someone asks, “How do I prevent overselling inventory?” Three candidate notes have the following simulated relevance probabilities. The example applies three policies to the **same judgments**:

| Note | Rank only | Accept at or above 0.70 | Also reject at or below 0.30 |
| --- | --- | --- | --- |
| Atomic stock updates | 1 (0.97) | Accepted | Accepted |
| Transaction isolation | 2 (0.63) | Rejected | Uncertain |
| Git branches | 3 (0.12) | Rejected | Rejected |

Ranking alone makes no claim that a note is a match. With one threshold, 0.63 falls short. With two thresholds, it stays available for review. Even if you ask for two accepted notes, only one qualifies. Decision never fills that group with uncertain results.

The thresholds are examples, not defaults. A missing judgment is an error, not a rejection. Keeping the original probabilities lets you change the policy without running the model again.

## Simulate a Recipe

Install dependencies with pnpm 10. After installation, both commands work offline:

```sh
pnpm install --frozen-lockfile
pnpm -s decision simulate examples/knowledge-search --input examples/knowledge-search/items.json
pnpm -s decision test examples/knowledge-search
```

The [Recipe](./examples/knowledge-search/recipe.yaml) sets `rejected: 0`, so the simulation returns one accepted note, one uncertain note, and an empty rejected group. `total` still counts all three inputs. Edit the thresholds and rerun the same [items](./examples/knowledge-search/items.json) to see what changes.

- Use a directory with one `recipe.yaml` or `recipe.json`, or pass a file directly. With a single file, `test` requires `--cases <file>`. Use `--input -` or `--cases -` to read standard input.
- The [v1 schema](./schemas/recipe.v1.json) defines the offline format. Each item supplies exactly the declared judgments. IDs are optional and must be unique when supplied.
- In [test cases](./examples/knowledge-search/tests.yaml), `judgments` checks one decision before output limits. `items` checks the final batch. `expect` selects fields; arrays check length and order. Optional `tolerance` applies to numerical judgments and metric values, coverage, and denominators, not ranks or indices.
- The CLI prints JSON to stdout. Exit code `0` means success, `1` means a failed assertion or execution error, and `2` means invalid arguments or data. A rejected or uncertain item is not an execution error.

### Read results in the terminal

Use `--format table` or `--format text` with `simulate`, `test`, `replay`, `eval`, and the seven model commands, including previews. JSON remains the default. Only JSONL supports `--stream`.

```sh
pnpm -s decision simulate examples/knowledge-search --input examples/knowledge-search/items.json --format table
pnpm -s decision test examples/document-review --format text
```

The table shows original indices, group ranks, judgments, and decisions. Text uses one line per returned row. Group counts are **after** limits, while `total` counts inputs. A multi-label item can appear in more than one group. Errors and partial coverage remain visible, and the exit code does not depend on formatting.

### Register a Recipe by name

From the repository root, create a project marker explicitly, then register the sample directory:

```sh
mkdir -p .decision
pnpm -s decision recipe validate ./examples/knowledge-search
pnpm -s decision recipe add ./examples/knowledge-search --name notes
pnpm -s decision recipe list
pnpm -s decision recipe show project:notes
pnpm -s decision test project:notes
pnpm -s decision simulate project:notes --input examples/knowledge-search/items.json
pnpm -s decision recipe remove project:notes
```

- A project registration defaults to a **link**. It follows edits to the exact Recipe file inside the project. Removing a link leaves the source untouched. If the file disappears, the link fails rather than selecting another file.
- `recipe add ./examples/knowledge-search --scope global --name notes` saves a **copy** of the definition only. Use `--include-tests` to include a validated companion suite on add or update. `recipe update global:notes ./examples/knowledge-search` validates the replacement before switching versions. Repeat `--include-tests` on each update that should include tests. `--mode copy` and `--mode link` override the defaults.
- Use a registered name with `run`, `simulate`, `test`, or `replay --recipe`. If both scopes contain `notes`, specify `project:notes` or `global:notes`. Use `./notes` to select a directory instead. `list` shows registration metadata; `show` and `validate` read the current definition.
- The CLI looks for the nearest `.decision/` from the working directory up to the Git root, without merging nested projects. `--project <root>` requires an existing marker. Discovery never initializes a project or treats `~/.decision/` as a project.
- The SDK only loads a project when explicitly requested. `loadRecipe('project:notes', { project: '/path/to/project' })` returns a validated `recipe` on success; pass that object to `simulate` or `client.run`.

### Scores, choices, and multiple rules

```sh
pnpm -s decision simulate examples/document-review --input examples/document-review/items.json
pnpm -s decision test examples/document-review
pnpm -s decision test examples/issue-triage
```

[Document review](./examples/document-review/recipe.yaml) combines four scores on a 1–5 scale with weights of 40%, 30%, 20%, and 10%. Scores of 4, 5, 3, and 4 yield **4.1**. The `audience` choice must be `public` or `internal`. Even when the score qualifies a public guide for publication, an uncertain higher-priority risk check can block that recommendation.

[Issue triage](./examples/issue-triage/recipe.yaml) evaluates each label independently. One issue can match both `performance` and `backend` while `security` remains uncertain.

| Decision mode | Output |
| --- | --- |
| Omitted | `items` preserves raw judgments and any metrics, without a verdict. |
| `boolean` | `groups` separates accepted, uncertain, and rejected items. |
| `single` | `single.matched` groups by label. `conflict`, `uncertain`, and `no_match` are separate states. Higher numbers win; priority defaults to 0. |
| `multiple` | `multiple` groups by label, then by Boolean outcome. Each group has its own sorting and limit. |

Combine conditions with `all`, `any`, and `not`. A comparison can use `eq`, `ne`, `lt`, `lte`, `gt`, `gte`, or inclusive `between: [low, high]`. Choices support `eq` and `ne` only. For labeled decisions, `rule_hits` lists the zero-based indices of all true rules, before priority resolution.

Numeric metrics support `sum`, `average`, `weighted_average`, `min`, and `max`. Normalize individual inputs explicitly with `min_max` or `divide_by_max`. `count` and `ratio` take a list of `conditions`. Metrics can read raw judgments, not other metrics.

An omitted judgment is an input error. Explicit `null` simulates an unavailable value and marks the input incomplete. By default an affected metric has no value. Set `missing: { policy: ignore, min_coverage: 0.8 }` to calculate from the remaining inputs when at least 80% of the weight is available. If a decision needs an unavailable value, simulation fails rather than guessing.

## Ask without a Recipe

Start with a text string. This example only previews a request and needs no API key:

```sh
printf '%s\n' '"The search API takes eight seconds."' | \
  pnpm -s decision check 'Is the response slow?' --input - --preview \
    --model jev-1.16.0 --allow-fields item.text --accept 0.7 --reject 0.3
```

| Command | What it returns when executed |
| --- | --- |
| `check <question>` | A probability. Optionally describe both outcomes with `--yes` and `--no`. |
| `choose <question> --options client,server` | One option and its distribution. `--exists <question>` adds a separate probability that any option fits. |
| `score <question> --level Clear --level Delayed --level Blocked` | A fractional position from 0 to 2. Supply 2–10 descriptions in ascending order. |
| `classify --labels performance,security` | An independent probability per label. With thresholds, multiple labels can match. |
| `rank <query>` | Candidates sorted by relevance. Authorize `context.query` as well as the item fields. |
| `ask <questions-file>` | Named judgments with independent field bindings. No Recipe name, version, or local rules required. |

The first five commands accept a string, a `.txt` file, a structured item, a homogeneous array, or a `.jsonl` file with one string or object per line. Use JSON or YAML for stdin (up to 32 MiB). Strings map to `item.text`; structured items require `--fields` for text or `--image-fields` for images, and separate authorization for each selected field. `check`, `score`, `classify`, and `rank` make no decision unless given `--threshold N` or both `--accept HIGH --reject LOW`. Boundaries are inclusive.

For `check`, `choose`, `score`, and `classify`, `--criteria <file>` replaces inline criteria. Use a JSON or YAML object with `true` and `false`, `options` and optional `exists`, `levels`, or `labels`, respectively. [Custom label questions](./examples/issue-triage/labels.yaml) make the meaning of each label explicit. Criteria files cannot grant permission.

For mixed judgments, use a [question file](./examples/issue-triage/questions.yaml) and [input data](./examples/issue-triage/input.json). The first two questions share a request. The score sees only the summary, so it gets a separate request.

```sh
pnpm -s decision ask examples/issue-triage/questions.yaml --preview \
  --input examples/issue-triage/input.json --model jev-1.16.0 \
  --id-field id --allow-fields item.title,item.summary
```

## Preview a model request

Use [source items](./examples/knowledge-search/input.json) instead of simulated judgments. This command builds the exact request bodies locally without reading an API key, writing a record, or contacting a model:

```sh
pnpm -s decision run examples/knowledge-search --preview \
  --input examples/knowledge-search/input.json --model jev-1.16.0 \
  --id-field id --return-fields title,path \
  --allow-fields context.query,item.title,item.summary
```

The preview contains three requests. Each sees only the query, one title, and one explicit summary. The ID and path stay local. Without `--allow-fields`, the command reports the required field names and exits `4` without printing input values. Preview output with permission **does contain the approved values**; handle it as sensitive data.

For ranking without a Recipe or a threshold, pass an array of candidates. `--fields` selects text fields; it does not authorize sending them.

```sh
printf '%s\n' '[{"id":"A","title":"Atomic stock updates"}]' | \
  pnpm -s decision rank 'How do I prevent overselling?' --input - --preview \
    --model jev-1.16.0 --id-field id --fields title --allow-fields context.query,item.title
```

Keep local search independent of the model. The [caller example](./examples/knowledge-search/local.ts) searches titles locally and reports semantic availability separately. This command works without the SDK or a network connection:

```sh
node examples/knowledge-search/local.ts 'Atomic stock'
```

### Accounts and profiles

A profile selects a model and a credential source. It never grants permission to send fields. To use the system credential store, enter the key at the hidden prompt, then select a default profile:

```sh
decision auth add work
decision profile add work --model jev-1.16.0 --auth work
decision profile use work
decision profile current
```

| Credential source | How it works |
| --- | --- |
| `env` | Reads `TYPESAFE_API_KEY` from the process environment. This is the default for `--model` and older model-only profiles. |
| `env-file` | Reads only `TYPESAFE_API_KEY` from an existing `~/.decision/.env`, never the project directory. This is an explicit plaintext source, not a fallback. On macOS/Linux, run `chmod 600 ~/.decision/.env` first. |
| A lowercase alias such as `work` | Uses the system credential store. A missing or locked store fails the operation; Decision never silently switches sources. |

If you already maintain the user `.env` file, you can reference it without importing or duplicating the key:

```sh
pnpm -s decision profile add personal --model jev-1.16.0 --auth env-file
pnpm -s decision profile use personal
pnpm -s decision run examples/knowledge-search --preview \
  --input examples/knowledge-search/input.json --allow-fields context.query,item.title,item.summary
```

- Choose `--profile <name>` or `--model <id> [--auth <source>]` to override the default for one invocation. Otherwise the CLI uses a user-approved project default, then the global default selected by `profile use`. Preview does not read or verify a key.
- `~/.decision/projects.json` can bind a canonical project root to a profile and field ceiling: `{"/path/to/project":{"profile":"work","allowedFields":["item.title"]}}`. Repository files cannot select credentials or widen access. `Client.fromProfile(undefined, { project: '/path/to/project' })` opts into this binding.
- `profile list`, `show`, `update`, and `remove` manage `~/.decision/profiles.json`. Removing the default clears the selection. Profiles store references, not API keys.
- `auth add` and `auth update` also accept `--stdin`, `--from-env`, or `--from-env-file` instead of a prompt. Importing does not remove the original. Never put a key in a CLI argument. `auth list` reads only the alias index. `auth remove <alias>` rejects aliases still in use.
- To limit outbound fields for all CLI invocations, set `~/.decision/permissions.json` to an object such as `{"allowedFields":["context.query","item.title","item.summary"]}`. `profile add` and `update` accept `--limit-fields` to restrict the profile further. Each call still needs `--allow-fields`.

### Execution and replay

- **Live calls can incur charges.** Only replace `--preview` with `--execute` after reviewing the data and target. The CLI resolves the selected credential after validation. The destination is fixed to `https://api.typesafe.ai/v1/systemone`; redirects are disabled. The plan is rebuilt on every invocation.
- Each live judgment needs explicit `state` bindings. By default, questions share a request only for identical bindings on one item. Scores need 2–10 ordered `levels` with one description per unit from `scale.min` to `scale.max`. The adapter adds `scale.min` to the zero-based score without rounding. Token limits are not verified during preview.
- Strict mode withholds final decisions on a failed request. `--best-effort` returns successful items with original indices and reports failures (exit `3` for partial success). `--retries 0` disables the default two extra attempts for confirmed connection failures and explicit throttling or overload. A lost response is not retried.
- For an execution, add `--record records/search.jsonl` or `--record-dir records` after creating the directory. Files are created exclusively before the first request. The record includes the Recipe, IDs, judgments before filtering, and execution metadata. Keep it private; never embed secrets or sample data in a Recipe or ID.
- `pnpm -s decision replay records/search.jsonl --recipe examples/knowledge-search` recalculates decisions without credentials. Omit `--recipe` to use the recorded definition. You may change thresholds, metrics, sorting, or limits, but not the judgments. Replay does not restore local return fields.
- `replay` requires a successful run by default. `--allow-partial` reuses verified successes from an interrupted or partially failed run, reports missing indices, and exits `3`. It never calls a model. Truncated files, failed checksums, and conflicting IDs or indices are rejected even in partial mode.

### Native Jev batches

`--batch-size` (SDK: `batchSize`) sets an **upper bound on candidates per request**, not an output limit. Omit it or use `1` for the original per-item wire format. Set it to `auto` or an integer greater than one to enable native batches. This example plans one request, three candidates and three judgments:

```sh
pnpm -s decision run examples/knowledge-search --preview \
  --input examples/knowledge-search/input.json --model jev-1.16.0 \
  --id-field id --return-fields path --batch-size auto --concurrency auto \
  --allow-fields context.query,item.title,item.summary --retries 0
```

The options are **independent**. Both default to `1`. A numeric setting overrides only its own dimension. For example, `--batch-size auto --concurrency 2` keeps at most two batches in flight. `--concurrency auto` alone never changes the request layout.

| Candidates per input | `--batch-size auto` | `--concurrency auto` |
| ---: | ---: | ---: |
| 1–100 | 30 | 4 |
| 101–300 | 50 | 8 |
| 301+ | 100 | 16 |

These are ceilings, not performance or cost guarantees. Preview `schedule.batch_size` (native batches only) and `schedule.concurrency` for the resolved limits. `schedule.effective_concurrency` shows the available workers after packing, before rate limits. For example, 300 short items can fit in six batches of 50, so only six of eight workers are needed. Evaluation chooses batch sizes independently per case and uses the largest case for the reported batch ceiling and shared worker limit.

- Use with `rank`, other shortcuts, `ask`, `run` or live evaluation. All judgments must have identical bindings (including aliases), at least one item field, and no images. Custom providers are not supported. Incompatible plans fail before execution instead of silently issuing more requests. Each evaluation case gets its own batches.
- Only approved context bindings enter `body.state`. Each `body.questions.qN.instructions` contains the fixed `question` and **one** `candidate` with approved item bindings. IDs and local return fields are not added. Do not select path fields or embed private paths in approved text. Inspect both state and questions; changing where the candidate appears can change model answers. Recheck accuracy before rollout.
- Decision packs whole candidates using UTF-8 JSON bytes as a conservative input token estimate (`estimated_tokens`), including criteria, repeated fields and shared context. It splits at 64,000 per request or 32,000 per question including context. A single candidate that cannot fit fails preflight, without truncation. These are **not** tokenizer counts or a cost guarantee. For native batches, `--token-rate-limit N` (SDK: `tokenRateLimit`) further caps each request and estimated input over a rolling second, including retries. Set this and `--rate-limit` for your account; Decision does not discover quotas.
- Preview `total`, `judgment_count` and `requests.length` count inputs, planned judgments and planned requests. On execution they count inputs, validated answers and started requests. `index` is the first index, `indices` lists all batch members. Count `attempts` and `usage` once per request; `item_distributions` is keyed by original index and judgment. A missing or invalid answer fails the entire request. Decisions, stable sorting, limits and evidence remain per item. Fewer requests do not guarantee lower token usage, price or latency.

### Batch execution and JSONL

Preview the schedule for [three synthetic issues](./examples/issue-triage/batch.jsonl) without sending any requests:

```sh
pnpm -s decision check 'Does this report describe a slow response?' \
  --input examples/issue-triage/batch.jsonl --id-field id --fields title,summary \
  --model jev-1.16.0 --allow-fields item.title,item.summary --preview \
  --concurrency 2 --rate-limit 5 --timeout 10s --deadline 1m \
  --best-effort --format jsonl --stream --order input
```

Preview returns a single plan. During execution, `--concurrency` sets the number of items (or native batches) processed at once (1–32, default 1). `--rate-limit` spaces request starts per second, including retries. The per-attempt timeout defaults to 10 seconds. An optional deadline covers the entire execution, including queues and retry delays. Durations use `ms`, `s`, or `m`.

`--format jsonl` alone renders results after processing. Add `--stream --best-effort` to receive one `item` per completed input followed by a `summary`. Streaming defaults to completion order; `--order input` waits for earlier items. Each worker holds at most one batch until delivery finishes. Sorting and group limits require the full result, so `rank` and Recipes with those settings cannot stream. Inputs are still validated in full before the first request.

The first Ctrl+C cancels outstanding work and closes the record (exit `130`); a second forces exit. A total deadline exits `5`. Cancellation cannot guarantee that the server stopped processing a request or waived its charge.

## JavaScript and TypeScript SDK

Import `simulate` and `test` from `@decision-cli/decision` or call the same methods on `new Client()`. When working from source, run `pnpm build` first. The SDK accepts objects and does not discover local configuration by default. To opt in, use `Client.fromProfile('work')`, or `Client.fromProfile()` for the user default. On success, use `result.client`; on failure, inspect `result.error.code`. The selected model, source and field limits are fixed for the client; the key is read only at execution.

```js
import { simulate } from '@decision-cli/decision';

const result = simulate({
  schema_version: '1', name: 'search', version: '1.0.0',
  judgments: { relevance: { type: 'probability', question: 'Does the note help?' } },
  decision: {
    mode: 'boolean',
    when: { relevance: { accept: { gte: 0.7 }, reject: { lte: 0.3 } } },
  },
}, { judgments: { relevance: 0.63 } });

if (result.status === 'failed') console.error(result.error.code);
else if ('groups' in result) console.log(result.groups.uncertain.length); // 1
```

For `test`, check `failed` on a successful report: a completed suite can still have failing assertions.

Use `client.previewCheck(question, input, options)`, `previewChoose`, `previewScore`, `previewClassify(input, options)`, `previewRank(query, input, options)`, `previewAsk(questions, input, options)`, or `preview(recipe, input, options)`. Their asynchronous counterparts are `check`, `choose`, `score`, `classify`, `rank`, `ask`, and `run`. The standalone execution functions take a client config first, followed by the same arguments.

Supply `apiKey` only for execution. `allowedFields` on the client is a ceiling; each call must also specify `allowFields`. Use `criteria: { true, false }`, `options` and optional `exists`, `levels`, or `labels` for the respective shortcuts. `replay(path, recipe?)` stays offline.

```js
import { Client } from '@decision-cli/decision';

const client = new Client({ model: 'jev-1.16.0' });
const plan = client.previewRank('How do I prevent overselling?', [
  { id: 'A', title: 'Atomic stock updates', path: 'notes/stock.md' },
], { fields: ['title'], idField: 'id', allowFields: ['context.query', 'item.title'],
  batchSize: 'auto', concurrency: 'auto', retries: 0 });
if (plan.status === 'success') console.log(plan.requests.length); // 1
```

All model methods accept `concurrency`, `rateLimit`, `timeoutMs`, `deadlineMs`, and an `AbortSignal` in `signal`. With `mode: 'best-effort'`, use an async `onItem` callback and optional `order: 'input'` to consume results as they arrive. The SDK also returns the aggregate result. `replay(path, recipe, { allowPartial: true })` enables partial replay.

### Use a custom provider

Pass a trusted `Provider` directly to `new Client({ model, provider })`. The [offline example](./examples/custom-provider.ts) uses synthetic answers and requires neither an API key nor a network connection:

```sh
node examples/custom-provider.ts
```

A provider declares `name`, `models`, `capabilities` (`probability`, `choice`, `score`), and optionally `maxRequestBytes`. Its `execute(request, { signal, timeoutMs })` receives the model, authorized state, and questions keyed by request-local IDs. Return `{ status: 'success', answers: { q0: { value: 0.9 } } }` for a single probability. Answer every supplied ID exactly once. Scores use the Recipe's scale. Model version, usage, confidence, and distributions are optional; missing data is not invented.

Only return `TEMPORARY_FAILURE` when retrying is known to be safe. Return `EXECUTION_UNKNOWN` if the request may have run. The runtime owns retries and cancellation. The provider owns its credentials and transport; do not combine it with `apiKey` or `fetch`. Previews show the adapter input with image bytes replaced by metadata, not its downstream HTTP request. Replay uses recorded judgments without executing adapter code. Neither the CLI nor Recipe files load plugins.

## Evaluate a Recipe

`eval` can generate predictions, score them and compare them with a baseline in one operation. Use `eval run` to generate predictions and evidence separately, for example when the environment running the model must not have access to reference answers.

### Try it without a model

The [offline example](./examples/evaluation/offline.ts) uses a deterministic SDK provider and synthetic notes. It checks the workflow, not model accuracy. Save its JSON report and evidence, then rescore that evidence without the provider:

```sh
work=$(mktemp -d)
node examples/evaluation/offline.ts "$work/evidence.jsonl" > "$work/fixture.json"
pnpm -s decision eval score --evidence "$work/evidence.jsonl" \
  --gold examples/evaluation/gold.jsonl --format table
```

To inspect the nine planned requests for three questions and three shared candidates, use this **offline preview**:

```sh
pnpm -s decision eval examples/knowledge-search \
  --dataset examples/evaluation/dataset.yaml --candidates examples/knowledge-search/input.json \
  --gold examples/evaluation/gold.jsonl --model jev-1.16.0 \
  --allow-fields context.query,item.title,item.summary --preview
```

- **Live evaluation:** only replace `--preview` with `--execute` when you intend to send the authorized fields and pay for model calls. Add `--baseline <report.json>` and `--config <gates.yaml>` to compare. The result contains `score`, optional `comparison`, and the final `gate`. Both a score report and a one-shot JSON report can be used as CLI baselines. Recording is optional.
- **Standalone generation:** use `eval run <recipe>` with the same dataset and model flags, omit `--gold`, and specify `--record <new.jsonl>` or `--record-dir <dir>` for execution. The JSON result includes `predictions`. Preview and standalone generation do not use inline answers. Only the scoring stage uses Gold; it is never added to model state or evidence.
- **Offline reuse:** `eval --evidence <file>` or `eval --predictions <file>` can score and compare with `--baseline` without a model. With evaluation evidence, `--recipe <recipe>` can change thresholds, sorting and limits, not the questions. Use `--allow-partial` explicitly for an intact file from an incomplete run. Ordinary `replay` does not combine rankings across cases.
- **Prediction kind:** sorted items or sorted boolean groups default to `ranking` (all items or the accepted group). Candidate `id` must be unique within each case. Raw rankings precede filtering and limits. Other cases take one item: boolean, single and multiple decisions produce `decision`, `choice` and accepted `labels`; one ungrouped judgment produces `choice` or numeric `score`. Use `--prediction` to select a compatible kind explicitly. Gold never selects it.
- **Execution:** all cases share concurrency, rate limits and one deadline. With `--best-effort`, a missing candidate makes that case unscorable, not an empty ranking. Execution errors, partial completion (`3`), deadline (`5`) and cancellation (`130`) take priority over quality gates.

SDK: `client.previewEvaluation(recipe, dataset, options)`, `client.runEvaluation(recipe, dataset, { allowFields, record })` and `client.evaluate(recipe, dataset, { allowFields, gold, scoring, baseline })`. The last two execute the selected provider. For offline use, `replayEvaluation(path, recipe?, { allowPartial }?)` returns predictions and `scoreEvidence(path, gold, { recipe, dataset, scoring, allowPartial })` returns a score report. The options object for each offline function is optional.

### Score and compare saved predictions

`eval score` compares predictions with reference answers, also called Gold. It does not call a model or read a profile. `eval compare` pairs two saved JSON reports by case ID and checks whether the inputs, answers, and metric definitions match. Both commands default to JSON and support `--format table` and `--format text` for reading results.

From the source checkout, score the [baseline](./examples/evaluation/baseline.jsonl) and [candidate](./examples/evaluation/candidate.jsonl) against the same [Gold](./examples/evaluation/gold.jsonl):

```sh
reports=$(mktemp -d)
for name in baseline candidate; do
  pnpm -s decision eval score --predictions "examples/evaluation/$name.jsonl" \
    --gold examples/evaluation/gold.jsonl --dataset examples/evaluation/dataset.yaml \
    --candidates examples/knowledge-search/input.json > "$reports/$name.json"
done
pnpm -s decision eval compare "$reports/baseline.json" "$reports/candidate.json" \
  --config examples/evaluation/gates.yaml --format table
```

Both versions score **50% on Hit@1**. The candidate fixes `stock` but breaks `git`. The [example gate](./examples/evaluation/gates.yaml) permits zero Hit@1 regressions, so the report says `failed`. Add `--require-pass` to exit `6` on failure or inconclusive evidence, or `2` if no gates were configured. The flag never changes the scores. Reports are not automatically promoted to baselines.

### Input and interpretation

- Use JSON/YAML arrays or JSONL files with unique string `id` values. Without a dataset, the Gold file defines the case list. Predictions need no model-specific metadata. For example, `{"id":"q1","ranked_ids":["a","b"]}` can be scored against `{"id":"q1","relevant_ids":["b"]}`.
- `relevant_ids` is exhaustive; `[]` explicitly means no correct candidate. Use `relevance: {a: 0, b: 2}` for grades. Unlisted candidates are unknown unless `complete: true`. An unlabeled first result and a known relevant second result give unknown Hit@1 but a positive Hit@3. Empty rankings, missing predictions, failed executions, and unlabeled cases are counted separately.
- Other pairs use `decision` (`accepted`, `rejected`, `uncertain`), `choice`, unordered `labels`, or a numeric `score` with either an exact value or an inclusive range in Gold. An unavailable metric is `null`, not zero. Each metric includes its denominator, unknown count and coverage.
- `--config` for scoring accepts `k` (default `[1, 3]`), `relevance_threshold` (default `1`) and `gates`. Comparison gates support `minimum`, `min_coverage`, `max_drop`, and `max_regressions`, each keyed by metric name. To reuse a saved baseline, set `baseline` relative to the comparison config and pass only the current report. `--baseline <file>` overrides this setting.
- An optional [dataset](./examples/evaluation/dataset.yaml) declares `split: development` or `holdout`, case IDs, context, and either shared candidates or per-case `items`. Use `expected` inline or a separate Gold entry for each case, never both. Compute `inputFingerprint({ context, items })` when generating predictions and save it as `input_fingerprint`. Missing fingerprints allow exploratory scoring, not a formal relative pass. Appended cases affect absolute gates; relative checks use the original cases only.

The SDK exports `scorePredictions(predictions, gold, options?)`, `scoreDataset(dataset, predictions, gold?, options?)`, `inputFingerprint(input)` and `compareReports(baseline, current, gates?)`. These functions work on objects. Store the JSON score report, not a rendered table, for comparison.

## Compare images (experimental)

[Layout review](./examples/layout-review/recipe.yaml) compares a shared reference with one screenshot at a time. Generate two synthetic panels in memory and inspect the planned requests **without sending them**, then test the decision thresholds with simulated answers:

```sh
node examples/layout-review/preview.ts
pnpm -s decision test examples/layout-review --format table
```

Declare `image` fields in a Recipe or question file. For shortcuts use `--image-fields screen` alongside any text `--fields`, or supply a single image descriptor directly as `item.image`. The following inputs are explicit; ordinary strings do not load files or fetch URLs.

| Source | Value |
| --- | --- |
| Local file | `{ "type": "image", "source": "file", "path": "panel.png" }` |
| Base64 | `{ "type": "image", "source": "base64", "data": "..." }` (standard padded encoding) |
| Data URL | `{ "type": "image", "source": "data-url", "data": "data:image/png;base64,..." }` |
| SDK memory | `{ type: 'image', source: 'bytes', data: bytes }` (`Uint8Array`, Node `Buffer` or `ArrayBuffer`) |

Images need **both** `--allow-fields` and `--allow-images` for their exact field paths. Approve each local file separately with `--allow-image-file`, relative to the working directory or absolute. For example, with your own `reference.png` and `panel.png`:

```sh
printf '%s\n' '{"context":{"reference":{"type":"image","source":"file","path":"reference.png"}},"items":[{"screenshot":{"type":"image","source":"file","path":"panel.png"}}]}' | \
  pnpm -s decision run examples/layout-review --input - --model jev-1.16.0 --preview \
    --allow-fields context.reference,item.screenshot --allow-images context.reference,item.screenshot \
    --allow-image-file reference.png --allow-image-file panel.png
```

SDK options are `imageFields`, `allowFields`, `allowImages`, and `allowImageFiles`. Evaluation datasets require embedded images rather than file paths so fingerprints identify content. Custom providers must opt in with `imageFormats: ['png', 'jpeg']` and receive validated bytes, not paths.

[Jev images](https://docs.typesafe.ai/images.md) are experimental. Still PNG/JPEG only, 280–1568 pixels per side, up to 16 MiB per file. Decision checks the 32 MiB request budget conservatively; the server's processed size and token count remain unverified. No resizing, downloads or Box localization. Previews show format, dimensions and byte count. Execution sends the original file bytes, which may contain metadata. Remove private information first. Evidence records judgments, not image data.

## Export a Recipe offline

```sh
work=$(mktemp -d)
pnpm -s decision check 'Does the issue describe a delay?' --accept 0.8 --reject 0.2 \
  --export-recipe "$work/delay.yaml"
printf '%s\n' '{"judgments":{"probability":0.6}}' | \
  pnpm -s decision simulate "$work/delay.yaml" --input - --format table
```

The result is `uncertain`. All seven model commands support `--export-recipe <new.yaml|new.yml|new.json>` **instead of** an input, permissions, model or execution mode. Criteria files are embedded, a rank query becomes `context.query`, and existing files are never overwritten. Review free-form questions and criteria before sharing: automatic checks cannot identify every secret in prose.

SDK `exportRecipe({ command: 'check', question: 'Does the issue describe a delay?', options: { accept: 0.8, reject: 0.2 } })` returns a validated `recipe` on success. You can also pass a Recipe directly or `{ command: 'ask', questions }`.

For host-only logic, `client.runWithDecision(recipe, input, decide, options)` accepts a trusted synchronous function instead of a Recipe decision. It receives a copy of the item's index, optional ID, judgments and metrics, and returns `accepted`, `uncertain` or `rejected`. This is not a sandbox. No configuration can load the function. Host decisions cannot be exported or restored offline, so recording is rejected before execution.

## What goes into a Recipe?

A Recipe can start with one question. Add computations and rules only when needed.

1. **Inputs:** shared context and the items to judge independently.
2. **Judgments:** which fields each question can see and how to assess probability, choose an option, or assign a score.
3. **Metrics and decisions:** local calculations, thresholds, and combinations of conditions that produce one or more outcomes.
4. **Results:** grouping, sorting, and limits that preserve each item's connection to the original input.

For search, the context is the query and each item is a note. For issue triage, the context could describe the project and each item would be an issue. Both tasks can use the same execution, retry, and evaluation logic.

## Data boundaries

- Your application collects data, selects candidates, and acts on results. Decision does not crawl knowledge bases, connect to business databases, or rewrite source data.
- Selecting a field does not authorize sending it. A Recipe cannot grant permissions, an API key is not consent, and images require separate authorization.
- Declarative Recipes cannot run arbitrary scripts. An incompatible model or failed request must not silently switch providers.
- Recording evidence is opt-in. Raw input, images, and credentials are excluded by default. Reference answers are for scoring only, never for model judgments.

## Compatibility and exit codes

Check `decision --version` (or `-v`) for the installed package version. Pin an exact version for reproducible automation. A source checkout may contain changes beyond the published package; record the Git revision when testing source builds.

| Contract | Version and compatibility |
| --- | --- |
| SDK | Public ESM exports and TypeScript types follow the npm package version. Import from `@decision-cli/decision`, not internal `dist` paths. Check the result's `status` before reading its fields. |
| CLI | JSON and JSONL follow the package version. Read stdout, allow additional output fields and match `status` and `error.code`, not English messages. JSONL execution emits `item` records and a final `summary`; a stream without a summary is incomplete. Help, version, table and text are for humans. |
| Recipe | `schema_version: '1'` is the format. `version` is the author's business revision. The schema is exported at `@decision-cli/decision/schemas/recipe.v1.json`. |
| Evidence | Ordinary runs use numeric header `version: 1`; evaluation uses `version: 'evaluation-v1'`. Native batches use `'batch-v1'` and `'evaluation-batch-v1'` respectively and require a batch-aware reader. Old ordinary v1 files without a provider mean TypeSafe. Keep the original JSONL bytes and final newline, including for partial replay. |
| Prediction and Gold | v1 is the strict record format described above, without a per-row version key. Keep IDs stable and unique. Do not invent missing fields, scores or input fingerprints. |
| Evaluation | Datasets, score reports and comparison reports use `schema_version: '1'`. Compare intact scores using the same split, inputs, answers and metric definitions. A successful evaluation is not necessarily a passing gate. |

Do not rewrite version tags to bypass validation. For an incompatible definition or format, keep the original artifact and regenerate it using the appropriate producer. Evidence checksums detect changes; they do not prove who produced a file.

| Exit | Meaning |
| ---: | --- |
| 0 | Completed, including negative or uncertain business answers. Without `--require-pass`, gate failure alone is not an execution error. |
| 1 | Failed execution, failed assertion, output/write failure or internal error. |
| 2 | Invalid arguments, input or configuration, including `--require-pass` without gates. |
| 3 | Partial results or partial replay. |
| 4 | Field authorization, credential or access failure. |
| 5 | Overall deadline exceeded, not an individual request timeout. |
| 6 | Completed evaluation with `--require-pass` and a failed or inconclusive gate. |
| 130 | Cancelled by Ctrl+C. |

## Development

Use Node.js 24 and pnpm 10 for development:

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

The default tests use synthetic examples and injected transports. They do not require a TypeSafe account.

Run these acceptance checks separately from a source checkout:

```sh
pnpm verify:package
pnpm verify:batch
pnpm verify:soak 60
```

The package check uses `npm pack`, checks the exact file list and installs the tarball with pnpm in a temporary consumer project. It needs cached dependency metadata and packages for offline installation. It runs the CLI, compiles an external TypeScript consumer and exercises the installed SDK. Packaging stops if `dist` contains stale outputs; inspect unexpected files before removing them. Nothing is published.

The hosted [stability workflow](./.github/workflows/stability.yml) runs on Linux, macOS and Windows. `pnpm verify:package npm` and `pnpm verify:package pnpm` install the local tarball using dependencies from the public registry. Live models and personal profiles are never required. The native store check is separate from the test suite: only run `node scripts/verify-keyring.mjs --temporary-entry` after building, if you approve creating, updating and deleting one random test alias in the OS store. It uses synthetic values and redirects Decision settings to a temporary directory.

The batch check starts five separate Node processes with a 256 MiB V8 old-space limit. Each processes 10,000 synthetic items at concurrency 8, streams in input order, records evidence and replays it. The reported peak RSS is whole-process memory, not just the JS heap. Timing excludes network and model latency. Streaming still retains the input plan and aggregate result.

The soak check reuses one client and process for 10–3600 seconds (default 60). It checks ordered delivery, cancellation, partial replay and abort listener cleanup. It compares retained heap after forced garbage collection at the start and end of the run. Growth of 16 MiB or more fails this synthetic regression check. Passing is not a guarantee of constant memory under other workloads.

Use English for all repository content outside `docs/`. Keep both READMEs in sync when changing examples or supported features.

## License

[MIT](./LICENSE)
