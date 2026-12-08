# CMem: rule memory that listens and applies rules

## Goal

CMem is a Claude Code plugin (a hooks module plus its own pane) that catches the rules a user states while working, offers in its pane to save each one with the right scope, and hands every saved rule over before the action it governs: soft rules go in beside the prompt, and hard rules may refuse a tool call, tell the model what to do instead and inform the user. The OpenRouter key for its classifier is set outside the chat and kept outside the repo. Existing auto-memory notes are reviewed when the plugin first starts.

Success, as decided for CMEM-IDEA-001:

- The user no longer has to repeat rules: restated rules fall clearly in the weeks after CMem ships.
- Claude clearly follows them better: replayed past cases are caught before the action.
- More than half of the save offers are accepted, and there are fewer than one false offer a day.

## Context

Research facts, read on 2026-12-05. The research file is `ideas/CMEM-IDEA-001-memory-that-listens-and-applies-rules/research.json`, cited here as `research.json`. The `data/` notes beside it are gitignored and stay out of the repo; only counts and model results are taken from them here.

- Verdict: go with changes, medium confidence; the user decided go (`research.json:5-9`, `ideas/ideas.json`). The research assumed CMem would be built inside ag; it was decided since that CMem is its own plugin and repo and must not depend on ag (`CLAUDE.md`).
- About 45 to 55 rules were stated in six weeks of real use, only about 8 as an explicit "save this". About 7 times a saved rule still failed: 4 were ignored, 2 were saved to the wrong project and 1 was over-applied (`research.json:11`).
- Rules come as corrections and complaints, not after "remember": that word appeared once in 1,887 typed messages. Spotting a rule has to read correction language (`research.json:12`).
- About 55% of the rules were global and 45% belonged to one project. Scope, clashes and updating an old rule matter more than storing more notes (`research.json:13`, the gap section `research.json:96-160`).
- Timing limit: context that a hook adds on a tool call reaches the model after the tool has run. A rule must therefore refuse before the call or go in with the prompt (`research.json:14`, `research.json:123`, `research.json:783`). Hook text is read as a low-authority reminder and may be ignored too (S24, `research.json:549`, `research.json:790`).
- Instruction following falls as rules pile up, to about 68% at 500 instructions (IFScale, https://arxiv.org/abs/2507.11538, `research.json:1261`). So only the rules that match go in, never the whole list.
- Classifier on OpenRouter, as the research measured it (S38, S39, `research.json:15`, `data/openrouter-models.md`): `google/gemini-3.5-flash-lite` got 35 of 35 test prompts right, with latency 0.69 s median, 0.85 s p90 and 1.06 s max, at about $0.18 per 1000 calls. It needs `reasoning: {effort: "minimal"}`. `qwen/qwen4-35b-a3b` on Alibaba also got 35 of 35, and 10 of 10 rule matches, at about $0.03 per 1000 calls and 0.63 s median. Every call uses a strict `json_schema` response format, `provider: {require_parameters: true}`, `max_tokens: 300` and temperature 0. These two are the research's picks; step 1.4 compares them with other models under the privacy settings below, and the user picks (Q9).
- **Decided 2026-12-05 (Q7):** no training on prompts is allowed. Every OpenRouter call CMem makes (the live classifier, the review job, the model comparison and the tests) sends `provider: {data_collection: "deny"}`, with `zdr: true` as well unless Q10 decides otherwise. A model or provider that cannot route that way is not used, and nothing falls back to a provider without these settings.
- OpenRouter's data policy, read 2026-12-05:
  - Provider routing (https://openrouter.ai/docs/guides/routing/provider-selection): `data_collection` defaults to `"allow"`, which allows "providers which store user data non-transiently and may train on it". `"deny"` means "use only providers which do not collect user data". The page does not say whether a provider that keeps prompts for a time without training them counts as collecting. `zdr: true` is a separate setting that restricts routing "to only ZDR (Zero Data Retention) endpoints". `require_parameters: true` routes only to providers that support every parameter sent.
  - Zero data retention (https://openrouter.ai/docs/guides/features/zdr): there are three tiers. ZDR is "no routine storage after processing" and no training. Safety Retention providers may keep prompts and responses to prevent abuse, but do not train on them. Retention and Training providers may store prompts and train on them. With `zdr: true`, Safety Retention endpoints are still used if the account's privacy settings allow them. Account-wide ZDR is set at https://openrouter.ai/settings/privacy, and the request setting works as an OR with it. OpenRouter's own ZDR exceptions are storage the user asks for and legal CSAM review.
  - Privacy and logging (https://openrouter.ai/docs/features/privacy-and-logging): the account's training opt-out stops routing to providers that train. Apart from ZDR, OpenRouter has no routing rule based on retention.
  - So "no training" and "no storing" are different settings. `data_collection: "deny"` covers training, and only `zdr: true` also rules out routine storage. Q10 asks which to require.
- OpenRouter models, read 2026-12-05 from https://openrouter.ai/api/v1/models (464 models), each model's `/api/v1/models/<id>/endpoints` and the public ZDR list at `/api/v1/endpoints/zdr`. Prices are per 1M tokens, input/output. The endpoints API has no data-policy field, so routing under `data_collection: "deny"` is checked live in step 1.4.
  - `google/gemini-3.5-flash-lite`, $0.30/$2.50: ZDR only on Google Vertex (standard $0.30/$2.50, priority $0.54/$4.50, flex $0.15/$1.25 but degraded that day). Google AI Studio is not ZDR.
  - `qwen/qwen4-35b-a3b`, $0.06/$0.36: Alibaba, the research's pinned provider, is not ZDR, so that pin is dropped. ZDR endpoints with structured outputs are PrimeIntellect (flex $0.03/$0.18, fp8 $0.06/$0.36), Venice $0.04/$0.30, Featherless $0.054/$0.324, Makora and AkashML at $0.06/$0.36.
  - Other cheap models with structured outputs on ZDR endpoints:
    - `google/gemini-3.1-flash-lite` $0.25/$1.50 (Vertex).
    - `openai/gpt-oss-20b` from $0.018/$0.09 (AkashML; also DeepInfra, CoreWeave, Parasail, Groq and PrimeIntellect).
    - `openai/gpt-oss-120b` from $0.03/$0.15 (Near AI; also CoreWeave, AkashML, DeepInfra, Groq and Cerebras).
    - `deepseek/deepseek-v4.1-flash` from $0.05/$0.48 (Wafer, DeepInfra and others).
    - `z-ai/glm-5.3-flash` from $0.036/$0.081 (Relace, Pareto, Wafer and Fireworks; Z.AI itself is not ZDR).
    - `mistralai/ministral-8b-2512` $0.15/$0.15 and `mistralai/mistral-small-2603` $0.15/$0.60 (Mistral's ZDR endpoint).
    - `upstage/solar-mini-4-5` $0.01/$0.04 (Upstage's ZDR endpoint).
    - `openai/gpt-6-luna` $0.10/$0.50 (OpenAI's ZDR endpoint, flex $0.05/$0.25).
    - `anthropic/claude-haiku-5.5` $0.10/$0.50 (structured outputs on a ZDR endpoint only on Vertex).
    - `google/gemma-4-26b-a4b-it` from $0.048/$0.174 (PrimeIntellect flex and others).
  - Left out: `meta-llama/llama-3.1-8b-instruct` has structured outputs on one ZDR endpoint only, at $0.22/$0.22. The `:batch` variants cannot serve live calls.
- Volume: 1,887 typed messages in six weeks (`research.json:12`) is about 1,360 a month. This is the base for step 1.4's monthly cost estimate.
- **Decided 2026-12-05 (Q4, changed from C to A plus manual removal):** auto-memory notes are kept untouched, and the user removes migrated notes by hand later. Claude Code loads the `MEMORY.md` index into every session, while CMem adds only the rules that match, so a deleted note would be lost whenever CMem misses a match or is off or missing. The review still turns each note into an offer, and an accepted offer becomes a rule with `sourceRef` set to the note (step 5.1). Step 5.3 checks notes against rules for clashes. Step 7.1 adds CMem-only mode for a trial: every note is backed up, Claude Code stops loading them, and one command restores them. From step 8.1, after the trial, the user may remove a migrated note in the pane once its rule has proved itself, with a kept copy and Restore.
- The user asked (2026-12-05) to back up the notes so they can be restored, and to run on CMem alone for a while. This is step 7.1 and the Phase 7 gate; the trial's length is Q11.
- RAID mitigations (`research.json:853-990`): cheap word checks first and the model only on candidates; a hard 1.5 s timeout that does nothing on timeout (`:865`); each miss logged visibly in the pane (`:877`); refusal kept for rules the user marks hard, with the others going in with the prompt (`:883`).
- Experiments to reuse as checks (`research.json:990-1006`): replay about 7 failed-rule cases handed over three ways; run both models over 100 paraphrased real messages; run a log-only listener for one week.
- Mod API, Claude Code 2.1.325 (plugin-authoring skill, `types/claude-code.d.ts` and `reference.md`):
  - In `prompt.submit`, `next({...e, context: [...]})` adds text the model reads beside the prompt, which the user never sees. `next(e)` resolves once the prompt has entered, so work done after it does not delay the prompt.
  - In `tool.call`, `{deny: text}` hands the model the text as the tool's error result before the tool runs. A failing guard is skipped, so it fails open, unless it has a `.catch`.
  - `$.http.fetch` has no timeout option, so a race against `$.clock.sleep` provides one. Plugin requests go through the host's web-fetch policy.
  - `$.process.run` takes `timeoutMs`. `$.ui.toast`, `$.ui.status` and `$.store` are available, and panes are built with `atom`, `$.ui.open` and `ui.render`.
  - Manifest `userConfig` values reach `register` as `options`, and sensitive ones are kept in secure storage.
- Claude Code memory docs (https://code.claude.com/docs/en/memory, read 2026-12-05): CLAUDE.md and auto memory are "context, not enforced"; to block an action, a PreToolUse hook is needed. Auto memory lives in `~/.claude/projects/<project>/memory/`, with `MEMORY.md` as an index of `- [Title](file.md) — line` entries. Each note has frontmatter `name`, `description`, `metadata.type` (feedback, project, reference or user) and `modified`.
- Turning auto memory off, from the same page ("Enable or disable auto memory", read 2026-12-05):
  - Claude Code has its own switch, so step 7.1 never has to move note files. The `/memory` toggle saves `autoMemoryEnabled` in the user settings, `~/.claude/settings.json`. `{"autoMemoryEnabled": false}` in a project's settings turns it off for that project only, and the environment variable `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` turns it off for a process.
  - While auto memory is on, the first 200 lines or 25KB of `MEMORY.md` load at session start. With it off, notes are neither loaded nor written, so during a trial CMem's capture is the only memory. The page does not say that turning it off deletes notes; the switch only changes settings, so the files stay on disk.
  - The toggle cannot turn auto memory back on in background sessions or in sessions started by another Claude Code session; the page says to run `claude` in a terminal and use `/memory` there. CMem's restore writes the setting directly, so it does not depend on the toggle.
  - `autoMemoryDirectory` can point auto memory to another folder. Notes are not swept by `cleanupPeriodDays`.
- Hooks docs (https://code.claude.com/docs/en/hooks, read 2026-12-05): a context string is capped at 10,000 characters.
- On the development machine, 11 projects have auto-memory notes, about 103 in all: 69 feedback, 25 project, 7 reference and 2 user (`data/current.md`). So the start-time review is a small LLM job of a few minutes.
- Precedent for the key: ag keeps provider keys in a DPAPI current-user file on Windows, the Keychain on macOS and `secret-tool` on Linux. The key is set by the user in their own terminal with a masked prompt and never printed (`../AgentsPlugin/plugins/ag/scripts/keystore.ps1:1-13`, `:111-250`). CMem copies the approach under its own name, without calling ag.
- Packaging precedent: `../AgentsPlugin/.claude-plugin/marketplace.json` points to `./plugins/ag`, whose `hooks/hooks.json` lists `./register.tsx` and whose `types/index.d.ts` declares its `PluginState`.

## Solution design

CMem is one hooks module. Pure modules hold the logic (store, pre-filter, request builder, classifier, matcher, review, note check), so they can be tested without a session. The module wires them to four events: `prompt.submit` (capture, and soft rules), `tool.call` (hard rules), `session.start` (pane, commands, first-run review) and `ui.render` (the pane). Every saved rule and offer lives in JSON files under `~/.claude/cmem/`, outside every repo. The classifier is the only network call. It runs only on prompts that pass a word check, it never blocks or delays the prompt, and every call goes only to OpenRouter endpoints that neither train on nor keep prompts. Which models it uses is decided by a measured comparison (step 1.4) before the capture loop is built. For a trial, CMem-only mode (step 7.1) backs up every auto-memory note and turns Claude Code's auto memory off, and a standalone restore script brings everything back even when CMem itself is broken.

### Architecture

```mermaid
flowchart LR
  subgraph Session[Claude Code session]
    P[User prompt] --> PS[prompt.submit hook]
    TC[Tool call] --> TG[tool.call guard]
    SS[session.start] --> RV[Auto-memory review]
    PANE[CMem pane]
  end
  PS -->|matched soft rules as context| M[Model]
  PS -->|after next: candidate text| PF[Word pre-filter]
  PF -->|candidates only| CL[Classifier client]
  CL -->|1.5 s timeout, fails open| OR[(OpenRouter: picked models, no-training ZDR endpoints only)]
  MC[model-compare script, step 1.4] -->|same request body, eval sets| OR
  MC --> RPT[Model report, user picks]
  RPT --> CFG[(config/models.json)]
  CFG --> CL
  CL --> OF[Offers]
  OF --> PANE
  PANE -->|save, edit scope, mark hard, dismiss| ST[(Rule store ~/.claude/cmem)]
  TG -->|match hard rules| ST
  TG -->|deny with do-instead text| M
  TG --> T[Toast and pane activity]
  PS -->|match soft rules| ST
  AM[(Auto-memory notes)] -->|read only| RV
  RV -->|raw copy, manifest, cached results| RS[(review folder ~/.claude/cmem/review)]
  RV -->|offers and clash offers| OF
  PANE -->|Remove or Restore, user-started| AM
  PANE -->|CMem-only on, off or keep, user-started| CO[cmem-only script]
  CO -->|copy and hash every note and MEMORY.md| BK[(backup ~/.claude/cmem/backup)]
  CO -->|autoMemoryEnabled false, or its old value back| CCS[(~/.claude/settings.json)]
  BK -->|restore, hash-checked| AM
  K[cmem-key script in the user's terminal] --> KS[(OS key store)]
  CL -->|reads key once per session| KS
  ST --> EV[(events.jsonl)]
```

### High-level design

Files under `~/.claude/cmem/`. Each write goes to a temporary name and is then renamed.

- `rules/user.json`: rules for every project.
- `rules/projects/<project-key>.json`: rules for one project. The key is a slug of the repo's root path, or of the working folder when it is not a repo.
- `offers.json`: pending offers.
- `events.jsonl`: the measurement log.
- `settings.json`: `shadow`, `classifier: on|off`, `maxInjected`, and an optional `models` override.
- `review/`: the auto-memory review job.
- `proof.json`: rules that passed their replay case (step 6.2), read by step 8.1.
- `cmem-only.json`: CMem-only mode's state: `{state: on|off, backup: <timestamp>, prior: <old autoMemoryEnabled value, or absent>, started, ended, outcome: kept|restored|null}`.
- `backup/<timestamp>/`: step 7.1's backup. It holds `files/<project-key>/` (every note and `MEMORY.md`, byte for byte), `settings.json` (a copy of `~/.claude/settings.json`), `manifest.json` (each file's original path, size and SHA-256), `restore.mjs` (a copy of the restore script) and `displaced/` (a note changed during the trial, kept aside before its backup is put back).
- `removed/<project-key>/`: copies of notes the user removed, with their `MEMORY.md` line and its position, for Restore.
- `model-compare/` and `reports/`: the model comparison's raw answers and the HTML reports.

In the repo, `plugins/cmem/config/models.json` holds the models picked in step 1.4 (`primary`, `fallback` and each model's own settings). Until the pick, it holds the research's two picks.

Rule:

```json
{
  "id": "r-20261205-ab12",
  "scope": "user | project",
  "project": "<project-key, project scope only>",
  "text": "Run the test suite on CI, not locally.",
  "when": { "tools": ["Bash"], "match": "\\b(vitest|jest|pytest)\\b", "words": ["test", "tests"], "always": false },
  "hard": false,
  "instead": "Push the branch and read the CI result.",
  "source": "prompt | auto-memory | manual",
  "sourceRef": "<auto-memory file path, auto-memory only>",
  "supersedes": "<rule id or null>",
  "status": "active | retired",
  "created": "2026-12-05T10:00:00Z",
  "updated": "2026-12-05T10:00:00Z",
  "stats": { "injected": 0, "denied": 0, "lastFired": null }
}
```

- An offer is `{id, kind: new|update|clash, draft: <rule fields>, updates: <rule id or null>, note: <auto-memory path or null>, excerpt: <first 200 characters of the prompt or note>, model, created}`. The excerpt stays in the local file only.
- Classifier output, from the research schema widened with `when` and `instead`: `{is_memory, kind, scope, updates, text, when, instead}`, with a strict JSON schema.
- An event is `{ts, type: offer_shown|offer_accepted|offer_dismissed|offer_not_rule|rule_injected|rule_denied|rule_repeated|rule_edited|rule_retired|classify_timeout|classify_error|note_clash|note_removed|note_restored|cmem_only_on|cmem_only_off|cmem_only_kept, ruleId?, offerId?, model?, ms?}`. It never holds the key or a prompt's text.
  - Decided 2026-12-06 (step 8.14): so Activity can show what triggered a row, `rule_denied` also holds the tool and the refused command (masked, at most 120 characters), `rule_injected` the words that matched, and a classifier error OpenRouter's own error message (masked, capped). They stay in the local `events.jsonl`; `/cmem-stats` only counts, so none of it reaches the report. Still no key, and no prompt text: the prompt an offer came from is the offer's existing local excerpt.

Capturing a rule:

```mermaid
sequenceDiagram
  actor U as User
  participant H as prompt.submit hook
  participant S as Rule store
  participant C as Classifier
  participant O as OpenRouter
  participant P as CMem pane
  U->>H: prompt
  H->>S: match soft rules for this prompt and project
  H->>H: next(e with matched rules as context)
  Note over H: the prompt is in, nothing waits from here
  H->>H: word pre-filter
  alt candidate
    H->>C: prompt and the rules in scope
    C->>O: picked primary, then fallback, with data_collection deny and zdr
    O-->>C: is_memory, scope, updates, when, instead
    C-->>H: draft, or nothing on timeout or error
    H->>P: offer (new, update or clash) and a toast
    U->>P: Save, change scope, mark hard, or Dismiss
    P->>S: write rule, retire the one it supersedes
  end
```

Applying a hard rule:

```mermaid
sequenceDiagram
  participant M as Model
  participant G as tool.call guard
  participant S as Rule store
  actor U as User
  M->>G: Bash "pnpm vitest run cart"
  G->>S: hard rules in scope matching tool and command
  alt a hard rule matches
    G-->>M: deny "CMem rule: run tests on CI. Do instead: push and read the CI result."
    G->>U: toast and pane activity line
  else no match, or the guard fails
    G->>M: next(e), the tool runs
  end
```

Migrating an auto-memory note, and removing it later:

```mermaid
sequenceDiagram
  actor U as User
  participant R as Review job
  participant N as Auto-memory notes
  participant S as Rule store
  participant P as CMem pane
  R->>N: copy each note to the raw store, read only
  R->>P: one offer per note
  U->>P: Save
  P->>S: rule with sourceRef set to the note
  R->>S: clash check against rules and other notes
  R->>P: mark migrated, or a clash offer
  Note over S,P: the rule passes its replay, and the CMem-only trial is kept
  U->>P: Remove (one note, or all proven), always user-started
  P->>N: hash check, then delete the note and its MEMORY.md line
  P->>P: keep a copy, offer Restore
```

The CMem-only trial:

```mermaid
sequenceDiagram
  actor U as User
  participant P as CMem pane
  participant X as cmem-only script
  participant B as Backup folder
  participant N as Auto-memory notes
  participant C as ~/.claude/settings.json
  U->>P: CMem-only on, or /cmem-only on
  P->>X: on
  X->>B: copy every note, MEMORY.md and settings.json, write the manifest
  X->>B: read each copy back and compare hashes
  alt a hash differs or a copy fails
    X-->>P: stop, nothing switched, say why
  else all copies verified
    X->>C: autoMemoryEnabled false, the old value kept in cmem-only.json
    X-->>P: on, applies to new sessions
  end
  Note over N,C: new sessions load no notes and write none, CMem rules are the only memory
  U->>P: at the end, keep (/cmem-only keep) or restore (/cmem-only off)
  P->>X: off
  X->>C: autoMemoryEnabled back to its old value
  X->>N: put back any missing or changed file, a changed one kept aside first
  X->>B: compare hashes with the manifest, print the result
```

### Screens (UX and UI)

The CMem pane is opened with `/cmem` and by a toast's hint when a new offer arrives. It has four sections, and from step 7.1 a CMem-only line; the design in step 4.1 settles the layout.

- Offers: each offer shows the rule text, the suggested scope (user, or this project), the `when` condition in words, and Save, Edit, Make hard and Dismiss. A Dismiss asks "not a rule" or "not now". An update or a clash shows the old rule beside the new one, with Replace, Keep both and Keep old.
- Rules: the rules in scope, grouped by user and this project, each with its hard mark, how often it fired, Edit, Make hard or soft, and Retire. A rule that came from an auto-memory note shows the note's state: migrated, differs, clash or proven. From step 8.1 it also shows Remove note, with Restore for a removed note, and the section has "Remove all proven".
- Activity: the latest lines, such as a rule injected, a tool call refused, or a classifier timeout or error (the miss shown visibly).
- Status line: the key (set or not set, never the value), classifier on or off, shadow mode, the review's progress, and from step 7.1 "CMem-only: on since <date>, day N of <trial length>" or "auto memory on".
- CMem-only (from step 7.1): one line with Turn on, or with Keep while the trial is on (no row once kept). Turn on first shows how many notes and projects will be backed up, where to, and that it applies to new sessions. From step 8.10 there is no Restore button: `/cmem-only off` turns auto memory back on.

States:

- Empty: no rules and no offers, with one line on how rules get caught.
- No key: says where to run `cmem-key set` and that capture is off until then. Applying saved rules still works.
- Classifying: a quiet marker while a call is out.
- Offline or error: the last error in words, with nothing blocked.
- First run: a "Review N auto-memory notes" offer, and the review's progress per batch.
- Shadow: offers are listed as "would have offered" and cannot be saved.
- CMem-only on: the status line says so in every session, and the trial's last day shows "Trial ends today: open the stats, then Keep, or /cmem-only off".
- CMem-only failed: the backup could not be verified, so nothing was switched; the pane names the file and the reason.

### Technical implementation

- Packaging: a marketplace at the repo root, `.claude-plugin/marketplace.json`, points to `plugins/cmem/`. That folder holds `.claude-plugin/plugin.json`, `hooks/hooks.json` (listing `./register.tsx`), `types/index.d.ts`, `src/*.ts` and `test/*.test.ts`. Checks are `claude plugin validate plugins/cmem` and `claude plugin test plugins/cmem`. Nothing imports or calls ag.
- The OpenRouter key:
  - It is never asked for, shown or accepted in the chat. The user runs `pwsh -File plugins/cmem/scripts/cmem-key.ps1 set` in their own terminal and types the key at a masked prompt (`Read-Host -AsSecureString`).
  - It is stored as on ag: a DPAPI current-user file at `~/.claude/cmem/secrets/openrouter.key` on Windows, the Keychain (service `cmem-openrouter`) on macOS, and `secret-tool` on Linux, falling back to a mode-600 file with a warning.
  - `cmem-key.ps1 check` and `where` report whether it is set and where, never the value.
  - The module looks for `OPENROUTER_API_KEY` first, then runs `cmem-key.ps1 get` once per session through `$.process.run` with a 5 s timeout. It keeps the key in memory only.
  - Errors, events and the pane mask anything shaped like `sk-or-…`. The key file sits outside every repo, and `.gitignore` also lists `*.key` as a guard.
- Request builder (`src/or-request.ts`): one function builds every OpenRouter request body, for the live client, the review job, the model comparison and the tests. It holds the classifier prompt and its version, the strict `json_schema`, `max_tokens: 300`, temperature 0, each model's own settings from `config/models.json` (such as `reasoning: {effort: "minimal"}` for Gemini) and `provider: {data_collection: "deny", zdr: true, require_parameters: true}` (`zdr` as Q10 decides). There is no provider order or pin, so OpenRouter picks among the endpoints that qualify. Nothing else builds a request.
- Classifier client:
  - It calls `POST https://openrouter.ai/api/v1/chat/completions` through `$.http.fetch`, raced against `$.clock.sleep(1500)`. The `models` list is the models picked in step 1.4, primary then fallback (default: the research's two picks, `google/gemini-3.5-flash-lite` and `qwen/qwen4-35b-a3b`).
  - On a timeout, a non-2xx answer, a "no endpoints" answer under the privacy settings or invalid JSON, it returns nothing and logs one event. It never retries in the live path.
  - The prompt sent holds the user's prompt (cut to 2,000 characters) and the texts of the rules in scope, so the model can mark `updates` and clashes. Nothing else is sent.
- Model comparison (step 1.4): `scripts/model-compare.ts` runs outside a session. It sends the eval sets to each candidate model with the same request body as the live client, keeps the raw answers untouched, scores only from them, and writes an HTML report that ranks the models and estimates the cost. The user's pick goes into `config/models.json`.
- Word pre-filter: correction and rule language ("always", "never", "from now on", "stop", "again", "don't", "remember", "next time", "why did you", "I told you") and imperative policy phrasing. The fixture's `is_memory` prompts must all pass it, and most one-off prompts must be filtered out. Slash commands and `isMeta` prompts are skipped.
- Soft rules:
  - On every prompt, the rules in scope are matched locally on `when.words` against the prompt text, together with every `always` rule.
  - At most `maxInjected` rules (default 8) and 2,000 characters go in as one context block headed "CMem rules for this request". This follows IFScale: only what matches goes in.
  - A rule's `injected` count goes up each time it is added.
- Hard rules:
  - `tool.call` matches `when.tools` and `when.match` against the tool name and its command or file path, for active hard rules in scope.
  - On a match it answers `{deny: "CMem rule <id>: <text>. Do instead: <instead>"}`, raises a toast and writes an event.
  - Its `.catch` lets the call through and logs an error event: it fails open, as the research's RAID asks.
  - Soft rules are never matched at tool time.
- Scope: the classifier suggests user or project, and the offer shows it before anything is saved. A rule saved to a project only fires there. A rule saved to user scope fires everywhere.
- Clashes and updates: the classifier's `updates` names an existing rule. Accepting an update retires the old rule and sets `supersedes`. A prompt that only restates an active rule logs `rule_repeated`, which is the measure of "the user no longer repeats rules", and makes no offer.
- Auto-memory notes: migrate, check, remove (decided by Q4).
  - The start-time review is a staged job (step 5.1) that follows `long-jobs.md`. It turns each note into an offer, and an accepted offer becomes a rule with `source: auto-memory` and `sourceRef` set to the note. Notes are never changed or deleted automatically.
  - While a note and its rule both exist, Claude sees both: the note through `MEMORY.md`, and the rule when it matches. Step 5.3 marks a note as "migrated" when its rule says the same thing. It makes a clash offer when the rule was saved with a different wording, scope, `when` or `instead`, when the note changed since the review, or when the note contradicts another active rule or another note. A clash offer has Edit the rule, Keep both and Retire the rule.
  - A migrated note is "proven" when its rule passed its replay case in step 6.2 (`proof.json`), the CMem-only trial ended with Keep (`cmem-only.json` outcome `kept`), and the rule logged no `rule_repeated` during the trial. The pane also shows how often the rule fired during the trial. A note in clash is never proven.
  - From step 8.1 the user may remove migrated notes in the pane, one at a time or all proven ones. CMem checks the note's hash first, deletes the note and its `MEMORY.md` line, keeps a copy under `removed/`, and offers Restore.
- CMem-only mode (step 7.1, always started by the user):
  - One plain Node script, `plugins/cmem/scripts/cmem-only.mjs`, does the work, using only Node's own modules and nothing from `src/`. So it runs even when the rule store is broken or the plugin does not load. `/cmem-only on|off|keep|status` and the pane's buttons call it through `$.process.run`; in a terminal it is `node <plugin>/scripts/cmem-only.mjs <command>`.
  - `on`: it copies every note and every `MEMORY.md` under `~/.claude/projects/*/memory/`, and `~/.claude/settings.json`, into `~/.claude/cmem/backup/<timestamp>/`, writes the manifest, then reads each copy back and compares its SHA-256. Only when every hash matches does it set `autoMemoryEnabled: false` in `~/.claude/settings.json` (user-wide, as Q12 decides), changing no other key and keeping the old value in `cmem-only.json`. It copies itself into the backup folder as `restore.mjs`.
  - It warns, and lists them, when a project's own settings set `autoMemoryEnabled: true` (project settings win over user settings) or when `autoMemoryDirectory` points elsewhere, since those notes would still load.
  - Claude Code reads the setting at session start, so the mode applies to new sessions. With auto memory off, Claude neither loads nor writes notes; CMem's capture is then the only memory, and the 6.1 stats measure how it copes.
  - Claude Code has its own switch, so the mode never moves or deletes note files. A fallback that moves files out is not built.
  - `off`, and `restore <timestamp>`: it sets `autoMemoryEnabled` back to its old value (or removes the key if it was absent). It then compares each backed-up file with the manifest. A missing file is put back, and a changed one is first copied to `displaced/` and then put back, byte for byte. Files added during the trial are left alone. It prints each file's result and ends with "all N hashes equal" or the files that differ. `node ~/.claude/cmem/backup/<timestamp>/restore.mjs off` does the same with CMem uninstalled.
  - `keep` records the outcome `kept`; auto memory stays off and the backup stays.
  - Backups are never deleted by CMem.
- Privacy: only candidate prompts and, in the review, auto-memory notes leave the machine. They go only to OpenRouter, and only to endpoints that do not train on them and, with `zdr: true`, do not keep them (Q7, Q10). `classifier: off` turns capture off. The README says what is sent and to whom.
- Risks:
  - The host's web-fetch policy may block openrouter.ai. Step 2.2 checks this, and the pane's error state names it.
  - A picked model may lose its last endpoint that qualifies. The "no endpoints" answer is logged as `classify_error` with that reason and shown in the pane, and the fallback takes the call. If both fail, capture pauses visibly, and step 1.4's comparison is rerun to pick again.
  - Claude Code or the user may change `~/.claude/settings.json` during the trial. `on` and `off` read it fresh and change only `autoMemoryEnabled`, so those changes stay; the copy in the backup is only for a manual restore. A settings file that does not parse stops the script with nothing changed.
  - A user may mark a rule hard with a pattern that matches too much. The offer shows a dry match against the last 20 tool calls in the session before Make hard is saved.

## Phase 1: Package, key, rule store and classifier choice

Status: done 2026-12-08
Gate: `claude plugin validate plugins/cmem` and the store tests pass; a key set in a terminal shows as "key set" in `/cmem-status` without the key appearing in any output, log or file in the repo; and the user reads step 1.4's model report and picks the classifier's primary and fallback (Q9), which are then written to `plugins/cmem/config/models.json`.

### 1.1 Plugin package and marketplace

- Files: `.claude-plugin/marketplace.json`, `plugins/cmem/.claude-plugin/plugin.json`, `plugins/cmem/hooks/hooks.json`, `plugins/cmem/hooks/register.tsx`, `plugins/cmem/types/index.d.ts`, `.gitignore`
- Design: Technical implementation (packaging)
- Acceptance: `claude plugin validate plugins/cmem` passes. After a local install the plugin loads, and `/cmem-status` prints "CMem loaded" with the store folder. `git grep -n "AgentsPlugin\|plugins/ag"` finds nothing under `plugins/cmem/`.
- Size: S
- Status: done 2026-12-05

### 1.2 OpenRouter key helper

- Files: `plugins/cmem/scripts/cmem-key.ps1`, `plugins/cmem/src/key.ts`, `plugins/cmem/test/key.test.ts`
- Design: Technical implementation (the OpenRouter key)
- Acceptance:
  - `cmem-key.ps1 set` reads the key at a masked prompt. `check` prints `set` or `not set`, and `where` prints the store kind and path. None of them prints the value.
  - The `key.ts` tests cover three things: the env var wins over the store; a missing key gives "not set" with no error; the masking function replaces `sk-or-…` shapes in any text.
  - `git status` shows no key file after `set`.
- Size: M
- Status: done 2026-12-05

### 1.3 Rule store

- Files: `plugins/cmem/src/store.ts`, `plugins/cmem/src/paths.ts`, `plugins/cmem/test/store.test.ts`
- Design: High-level design (rule, offer, files)
- Acceptance: the tests cover these behaviours:
  - Rules are added, listed by scope and project key, updated, and retired with `supersedes`.
  - Offers are added and removed.
  - Writes are atomic: they go to a temporary name and are renamed.
  - A file that is missing or corrupt reads as empty, and the bad file is kept aside.
  - Project keys are stable for the same repo opened from a subfolder.
- Size: M
- Status: done 2026-12-05

### 1.4 Classifier model comparison

This step needs the key from step 1.2 and nothing from step 1.3. It decides which models the classifier uses before the capture loop is built.

- Files: `plugins/cmem/scripts/model-compare.ts`, `plugins/cmem/src/or-request.ts`, `plugins/cmem/src/prefilter.ts`, `plugins/cmem/config/models.json`, `plugins/cmem/test/or-request.test.ts`, `plugins/cmem/test/fixtures/eval-set.json`, `plugins/cmem/test/fixtures/eval-paraphrases.json`, `plans/20261205-rule-memory-plugin/model-report.html`
- Design: Technical implementation (request builder, model comparison)
- Acceptance:
  - `eval-set.json` is the research's synthetic set (35 prompts and 10 rule matches), read first to confirm it holds no personal details (Q8).
  - `eval-paraphrases.json` adds about 80 new synthetic items, each with its expected fields. About 30 are rule or not a rule, including look-alikes. About 15 test user or project scope, about 15 test updates and clashes against a given rule list, and about 20 test hard or soft with `when` and `instead`. Nothing drawn from the user's real messages goes in; any such set stays in the gitignored `data/` folder.
  - `or-request.ts` builds the request body as Technical implementation describes. `or-request.test.ts` asserts the privacy settings, `require_parameters`, the strict schema, `max_tokens` and temperature for every model in the candidate list.
  - `prefilter.ts` gets the first word list from Technical implementation, so the report can count how many prompts pass it. Step 2.1 tunes and tests it.
  - Batch 0 meets its bar (below). The full run then scores 13 models: the research's two picks and the 11 others listed in Context.
  - The report ranks the models. Per model it shows:
    - precision and recall on is-a-rule, and scope accuracy;
    - `when` and `instead` quality: tools, words and the do-instead text checked against the expected fields, plus five side-by-side samples;
    - the valid-JSON rate with the strict schema;
    - latency median, p90 and max, against the 1.5 s timeout;
    - the share of calls that routed under the privacy settings, and the provider that served them;
    - the cost.
  - A model qualifies only if at least 98% of its calls route under the privacy settings, at least 99% return valid JSON, and its p90 is under 1.5 s. Qualified models are ranked by F1 on is-a-rule, then scope accuracy, then cost. The report recommends a primary and a fallback from a different model family, so one outage does not stop both.
  - Cost:
    - per 1000 calls, from the measured tokens times the prices saved on the run's day;
    - per month: about 1,360 typed messages times the share of the eval sets that passes the word check. This is an upper bound, since the sets are rich in rules; step 6.1 later counts the real rate;
    - once: reviewing about 103 auto-memory notes.
  - The report is self-contained HTML. Built from the synthetic sets only, it holds no personal data. It is written to `~/.claude/cmem/reports/`, copied into the plan folder as `model-report.html` for the record, and opened for the user.
  - At the Phase 1 gate the user picks (Q9). The pick goes into `config/models.json`, which steps 2.2, 5.1, 5.3 and 6.2 read.
- Size: M
- Status: done 2026-12-06
- Stages and commands, all as `node --experimental-strip-types plugins/cmem/scripts/model-compare.ts <stage> [flags]`:
  - `prices` saves `/api/v1/models`, each candidate's endpoints and the ZDR list into the raw store, untouched.
  - `fetch` sends each item to each model and keeps the raw answer untouched, with HTTP status, latency, tokens and the provider that served it. Results are cached by a hash of the model, the request settings, the prompt version and the item.
  - `score` reads only the raw store and the fixtures, and writes `scores.json`. A change to the scoring never needs a new fetch.
  - `report` reads `scores.json` and the saved prices, and writes the HTML.
- Raw store and manifest: raw answers go to `~/.claude/cmem/model-compare/<run-id>/raw/<model>/<item-id>.json` and prices to `raw/prices/`. The manifest is `~/.claude/cmem/model-compare/<run-id>/manifest.jsonl`, with model, item, status, attempts, last error and times. A rerun never edits raw files.
- Flags: `--models <list|all|picked>`, `--set <path>`, `--limit N`, `--batch-size N`, `--concurrency N`, `--only-failed`, `--reprocess`, `--ids`, `--dry-run`. A `--set` inside the gitignored `data/` folder writes its report there, never into the plan folder.
- Batch 0: 20 items covering every category, times all 13 models, which is 260 calls, in the foreground. It prints per model the calls that routed, valid JSON, errors by kind, median latency and cost. It must meet all of these:
  - Every call has a raw answer or a recorded error.
  - `score` runs from the raw store alone and prints the table.
  - At least two models route under the privacy settings.
  - Batch 0 costs under $0.05.
- Batches: one batch per model, about 125 items each, about 1,600 calls in all. Concurrency is 4 overall and 2 per model, so the run takes about 7 minutes in the foreground. After each model it prints a line with calls routed, valid JSON, p90 and cost so far.
- Failures:
  - The timeout is 10 s per call in this job; latency against 1.5 s is measured here, not enforced. A timeout, a 429 or a 5xx is retried up to 3 times with exponential backoff and jitter, honouring `Retry-After`.
  - A "no endpoints" answer under the privacy settings is not retried. It counts against that model's routing share.
  - A model whose batch fails more than 10% is marked failed and the run goes on with the others. The whole job stops on a 401, 402 or 403.
  - The expected cost is about $0.10 to $0.20 for the whole run. A cap of $1 stops the job.
- Commands to rerun: resume with `model-compare.ts fetch`. Retry failures with `fetch --only-failed`. After a prompt or settings change, run `fetch --reprocess`, which calls again only items whose cache key changed, then `score` and `report`.

## Phase 2: Capture loop: hear a rule and offer to save it

Status: done 2026-12-08
Gate: the user signs off the first working capture-and-store loop. In a real session a correction-style prompt gives an offer in the pane within about 2 s; Save writes it with the right scope; it is still there after a restart; and a prompt with no rule in it gives no offer.

### 2.1 Word pre-filter

- Files: `plugins/cmem/src/prefilter.ts`, `plugins/cmem/test/prefilter.test.ts`
- Acceptance:
  - On step 1.4's synthetic eval sets, every prompt with `is_memory: true` passes the filter and at least half of the one-off prompts are filtered out.
  - Slash commands and meta prompts are skipped.
  - If tuning changes how many prompts pass, `model-compare.ts report` is rerun so the report's monthly cost uses the new share.
- Size: S
- Status: done 2026-12-06

### 2.2 OpenRouter classifier client

- Files: `plugins/cmem/src/classify.ts`, `plugins/cmem/test/classify.test.ts`
- Design: Technical implementation (request builder, classifier client)
- Acceptance:
  - Unit tests with a fake fetch: the body comes from `or-request.ts` and has `provider.data_collection: "deny"`, `zdr` as Q10 decides, `require_parameters`, the strict schema, `max_tokens: 300`, temperature 0, each model's own settings, and a `models` list read from `config/models.json`: the models picked in step 1.4 (default: the research's two picks). A test fails if any path sends a request without the privacy settings.
  - A 1.5 s timeout, a 5xx answer, a "no endpoints" answer or bad JSON each return nothing and log one event.
  - `node --experimental-strip-types plugins/cmem/scripts/model-compare.ts fetch --models picked --limit 35`, then `score`, against the live API with the key from the env var or `cmem-key`: at least 34 of 35 `is_memory` right and 9 of 10 rule matches, every call routed under the privacy settings, and p90 latency under 1.5 s. It prints the cost of the run, about $0.01.
  - One live classifier call from inside a session, with a key set, shows whether `openrouter.ai` passes the host's web-fetch policy.
- Size: M
- Status: done 2026-12-06

### 2.3 Prompt listener and offers

- Files: `plugins/cmem/hooks/register.tsx`, `plugins/cmem/src/capture.ts`, `plugins/cmem/test/capture.test.ts`
- Design: High-level design (capturing a rule), Technical implementation (scope, clashes and updates)
- Acceptance:
  - A hook test shows that `next(e)` is called before any classifier call, and that the prompt is never dropped or delayed.
  - A candidate with `is_memory: true` adds one offer of kind new, update or clash and raises a toast. `is_memory: false` adds nothing. A restatement of an active rule logs `rule_repeated` and makes no offer.
  - With no key, nothing is sent and the status reads "no key".
  - With `shadow: true`, offers are kept as "would have offered" only.
- Size: M
- Status: done 2026-12-06

### 2.4 Basic pane for offers

- Files: `plugins/cmem/src/pane-basic.tsx`, `plugins/cmem/hooks/register.tsx`
- Acceptance:
  - `/cmem` opens a pane listing the pending offers with Save, Change scope and Dismiss. Save writes the rule through the store and removes the offer.
  - A test renders the pane with zero and with two offers.
  - This plain pane is replaced in Phase 4.
- Size: S
- Status: done 2026-12-06

## Phase 3: Apply rules before the action

Status: done 2026-12-08
Gate: the user signs off two live replays. With a hard rule "run tests on CI, not locally", a local test command is refused with the do-instead text, a toast and a pane line. A soft rule appears with a prompt that matches it and not with one that does not.

### 3.1 Rule matching

- Files: `plugins/cmem/src/match.ts`, `plugins/cmem/test/match.test.ts`
- Design: High-level design (rule `when`)
- Acceptance:
  - Prompt matching uses `words` and `always`, and tool matching uses `tools` and `match`. Both apply only to rules in scope for the current project.
  - On the eval set's 7 saved rules and 10 tool calls, the expected rule ids are matched with no false match.
  - An invalid regex in a rule makes that rule never match and logs one error. It does not throw.
- Size: M
- Status: done 2026-12-06

### 3.2 Soft rules with the prompt

- Files: `plugins/cmem/src/inject.ts`, `plugins/cmem/hooks/register.tsx`, `plugins/cmem/test/inject.test.ts`
- Design: Technical implementation (soft rules)
- Acceptance:
  - A hook test shows the context block holds only the matched rules, at most 8 rules and 2,000 characters.
  - Each injected rule's count goes up and a `rule_injected` event is written.
  - No block is added when nothing matches.
- Size: M
- Status: done 2026-12-06

### 3.3 Hard rules refuse the tool call

- Files: `plugins/cmem/src/guard.ts`, `plugins/cmem/hooks/register.tsx`, `plugins/cmem/test/guard.test.ts`
- Design: High-level design (applying a hard rule), Technical implementation (hard rules)
- Acceptance:
  - A hook test: a matching Bash call gets `{deny}` with the rule id, its text and its do-instead text, and a toast and a `rule_denied` event are written.
  - A call that does not match runs.
  - A guard that throws lets the call run and logs an error event.
  - A soft rule never refuses a call.
- Size: M
- Status: done 2026-12-06

### 3.4 Clashes, updates and making a rule hard

- Files: `plugins/cmem/src/capture.ts`, `plugins/cmem/src/store.ts`, `plugins/cmem/src/pane-basic.tsx`, `plugins/cmem/test/clash.test.ts`
- Design: Technical implementation (scope, clashes and updates, risks)
- Acceptance:
  - An update offer that is accepted retires the old rule and sets `supersedes`. Keep both leaves two active rules.
  - Make hard shows a dry match against the session's last 20 tool calls before it saves.
  - A rule saved with project scope does not fire in another project.
- Size: M
- Status: done 2026-12-06

## Phase 4: The CMem pane

Status: done 2026-12-08
Gate: the user signs off the pane from screenshots of every state on one review page.

### 4.1 Pane design

- Files: `design/<yyyymmdd>-cmem-pane/`
- Design: Screens (UX and UI)
- Acceptance: `/ag:design` (a development tool only, not a dependency of CMem) produces a design plan and images for these states: offers (new, update and clash, including a clash between a note and a rule), rules, rules from auto-memory notes (migrated, differs, clash, proven, removed with Restore), activity, empty, no key, offline or error, first-run review and shadow. Its `review.html` is opened for the user, and the user picks a layout.
- Size: S
- Status: done 2026-12-06 (layout B, tabs, taken as the overnight default; the pick is on the morning review page: `design/20261206-cmem-pane/review.html`)

### 4.2 CMem pane

The pane gets its design first (step 4.1). It splits into a UI part and a function part.

#### 4.2-ui Pane layout and states

- Files: `plugins/cmem/src/pane.tsx`, `plugins/cmem/test/pane.test.tsx`
- Design: Screens (UX and UI), the design from 4.1
- Acceptance:
  - The pane draws the four sections and every state in the design, and fits 24 rows by cutting long lists to "and N more".
  - Render tests cover each state.
  - The pane never shows the key's value.
- Size: M
- Status: done 2026-12-06

#### 4.2-fn Pane actions and data

- Files: `plugins/cmem/src/pane-actions.ts`, `plugins/cmem/hooks/register.tsx`, `plugins/cmem/test/pane-actions.test.ts`
- Design: High-level design, Technical implementation
- Acceptance:
  - Save, Edit, Change scope, Make hard or soft, Retire, Replace, Keep both, Keep old and Dismiss each change the store and log their event.
  - "Not a rule" logs `offer_not_rule`.
  - `pane-basic.tsx` is removed.
- Size: M
- Status: done 2026-12-06

### 4.3 Screenshots for sign-off

- Files: none in the repo; the review page goes to the temp folder.
- Acceptance: terminal screenshots of each pane state in a real session are put on one review page with the review-page script and opened in the browser.
- Size: S
- Status: done 2026-12-06 (16 states drawn by the plugin test kit at 60 columns, not captured from a live session: driving a live terminal overnight risked typing into the wrong window; the live `/cmem` check at 110 or more columns is on the morning review page)

## Phase 5: Review existing auto-memory notes at the start

Status: done 2026-12-08
Gate: the user looks at batch 0's offers in the pane and approves the full run, then checks the first clash offers from step 5.3 against the notes. Nothing in this phase changes or deletes a note.

### 5.1 Auto-memory review job

- Files: `plugins/cmem/src/review.ts`, `plugins/cmem/hooks/register.tsx`, `plugins/cmem/test/review.test.ts`
- Design: Technical implementation (start-time review)
- Acceptance:
  - Batch 0 meets the bar below.
  - The full run leaves every note `done`, `skipped` or `failed` with its error.
  - The job changes no auto-memory file: the hashes of the files before and after are equal. CMem never changes or deletes a note on its own; removal is only the user's action in step 8.1.
  - Nothing is saved as a rule until the user accepts its offer. An accepted offer saves a rule with `source: auto-memory` and `sourceRef` set to the note.
  - Its calls are built by `or-request.ts` with the models picked in step 1.4 and the privacy settings, and a test asserts this.
- Size: M
- Status: done 2026-12-06
- Stages and commands, all as `/cmem-review <stage> [flags]` inside a session:
  - `scan` lists `~/.claude/projects/*/memory/*.md`, leaving out `MEMORY.md`, into the manifest.
  - `fetch` copies each note untouched, with its hash, into the raw store.
  - `classify` reads only the raw store. It asks the classifier (the models picked in step 1.4) whether each note is a rule, and its scope, `when` and `instead`. Results are cached by a hash of the model, the prompt version and the note's hash.
  - `offers` turns the results into pending offers of source `auto-memory`. A note that matches an active rule becomes an update or clash offer.
- Raw store and manifest: the raw store is `~/.claude/cmem/review/raw/<project-key>/<file>`. The manifest is `~/.claude/cmem/review/manifest.jsonl`, with key, stage, status, attempts, last error and times. The cache is `~/.claude/cmem/review/cache/`. Rerunning never edits raw files.
- Flags: `--limit N`, `--batch-size N`, `--concurrency N`, `--only-failed`, `--reprocess`, `--ids`, `--since`, `--dry-run`. Resuming needs no flag.
- Batch 0: 25 notes spread over all projects with notes, run in the foreground. It prints counts by type, 5 sample offers, errors by kind and the measured rate. It must meet all of these:
  - Every note gets a result or a recorded error.
  - At least 90% of feedback notes come out as rule offers with a scope and a `when`.
  - At most 2 of the reference and user notes come out as rules.
  - At most 5% of the notes fail.
- Batches: 25 notes each, concurrency 2, about 60 notes a minute at a 0.7 s median. The whole run is about 103 notes in about 2 minutes, in the foreground. After every batch a line goes to the pane's activity and `review/progress.json`.
- Failures:
  - The timeout is 10 s per call. A timeout, a 429 or a 5xx is retried up to 3 times with exponential backoff and jitter, honouring `Retry-After`.
  - The job stops itself when a batch's failures pass 10%, or on a 401, 402 or 403.
  - The cost is about $0.02 for the whole run, with a cap of $0.50 that stops the job.
- Commands to rerun: resume with `/cmem-review classify`. Retry failures with `/cmem-review classify --only-failed`. Reprocess from the raw data after a prompt change with `/cmem-review classify --reprocess`, then `/cmem-review offers`.

### 5.2 First-run offer to review

- Files: `plugins/cmem/hooks/register.tsx`, `plugins/cmem/src/review.ts`
- Acceptance:
  - On the first `session.start` with no review done, the pane shows "Review N auto-memory notes", with N from a dry `scan`. Starting it runs batch 0 and pauses for approval.
  - Declining is remembered and the offer does not come back.
  - A later `/cmem-review scan` picks up notes that are new since the last run.
- Size: S
- Status: done 2026-12-06

### 5.3 Clash check between notes and rules

Removing notes moved to step 8.1 (Q4 changed). This step only checks and offers; it never changes a note.

- Files: `plugins/cmem/src/note-check.ts`, `plugins/cmem/src/review.ts`, `plugins/cmem/src/pane-actions.ts`, `plugins/cmem/hooks/register.tsx`, `plugins/cmem/test/note-check.test.ts`
- Design: Technical implementation (auto-memory notes), Screens (Rules)
- Acceptance:
  - A note whose rule says the same as the note's draft (the same text apart from whitespace, and the same scope, `when`, `instead` and hard mark) and whose file hash is unchanged is marked "migrated" in the pane, with no offer.
  - A note whose rule was saved with a different wording, scope, `when` or `instead`, or whose file changed since the review, is marked "differs" and gets a clash offer showing the note and the rule side by side.
  - The `clash` stage of the review job, `/cmem-review clash`, asks the classifier per project which notes contradict an active rule in scope or another note of that project or of user scope. Each pair it finds gets a clash offer and a `note_clash` event. Results are cached by a hash of the model, the prompt version, the note hashes and the rule texts, so only changed notes or rules are asked again. The stage runs after `offers`, and again on `session.start` when a note or a rule has changed.
  - Each clash offer has Edit the rule, Keep both and Retire the rule. Each changes the store and logs its event, and none changes the note.
  - `test/note-check.test.ts` uses a temp memory folder and a fake classifier, and covers migrated, differs, a changed note, note against rule, and note against note.
- Size: M
- Status: done 2026-12-06
- The `clash` stage follows step 5.1's job rules: the same raw store, manifest, flags, retries, error budget and cost cap, with calls built by `or-request.ts`. Its batch 0 is the first 3 projects with notes; the user checks those clash offers against the notes before the rest run. The full stage is about 11 project calls plus one call per changed note, under a minute in the foreground, about $0.01. Commands to rerun: `/cmem-review clash`, `/cmem-review clash --only-failed` and `/cmem-review clash --reprocess`.

## Phase 6: Measure success

Status: done 2026-12-08
Gate: the user reads the first weekly stats report and the replay report, and agrees the measures are counted right.

### 6.1 Event log and stats

- Files: `plugins/cmem/src/events.ts`, `plugins/cmem/src/stats.ts`, `plugins/cmem/hooks/register.tsx`, `plugins/cmem/test/stats.test.ts`
- Design: High-level design (event)
- Acceptance:
  - `/cmem-stats` writes a self-contained HTML report to `~/.claude/cmem/reports/` and opens it. Per week it shows offers shown, accepted and dismissed; false offers a day (`offer_not_rule`); restated rules (`rule_repeated`); rules injected and refused; and classifier timeouts and errors.
  - The tests count a fixed event log correctly.
  - The log never holds the key or prompt text.
- Size: M
- Status: done 2026-12-06

### 6.2 Replay and model check

- Files: `plugins/cmem/scripts/model-compare.ts`, `plugins/cmem/scripts/replay.ts`
- Acceptance:
  - Experiment 2, the model check, runs over the 100 paraphrased messages kept in the gitignored `data/` folder with `model-compare.ts fetch --set <path> --models picked`, then `score` and `report`. It prints false offers per 100, missed rules, scope right and worst latency for each of the models picked in step 1.4. The target is fewer than 3 false offers per 100 for the primary. All calls carry the privacy settings.
  - Experiment 1, the replay, runs `replay.ts` over the about 7 failed-rule cases, also kept only in `data/`. It shows each case caught before the action: refused when the rule is hard, or matched into the prompt's context when it is soft.
  - `replay.ts --migrated` builds one case for each rule that came from an auto-memory note: the classifier writes a prompt or tool call the rule governs, kept raw under `~/.claude/cmem/replay/raw/`, and the local matcher must catch it. Passes are written to `~/.claude/cmem/proof.json` for step 8.1. A test with a fake classifier covers a pass and a miss.
  - The reports go to the gitignored `data/` folder or `~/.claude/cmem/reports/`, and only counts go into a commit.
  - As an LLM run over many items it follows `long-jobs.md`: batch 0 is the first 20 messages; the run is about 200 calls plus one per migrated rule, about 3 minutes in the foreground, under $0.10 with a $1 cap; calls are retried 3 times with backoff; it stops at 10% failures; `--only-failed` and `--reprocess` work from the raw answers kept by `model-compare.ts` and `replay.ts`.
- Size: M
- Status: done 2026-12-06 (model check over 100: primary qwen 2 false offers per 100, 0 missed, scope 0.94, worst 3046 ms, 98 valid; fallback deepseek 3, 0, 0.80, 1343 ms, 100 valid; $0.0145; replay 7/7 passed; migrated 0 rules, none saved from notes yet; reports local only)

#### 6.2a The two sets in `data/` (Q16)

- Files: `ideas/CMEM-IDEA-001-memory-that-listens-and-applies-rules/data/paraphrased-100.json` and `replay-cases.json` (gitignored, never committed)
- Built on Claude (Opus medium): personal data. 100 paraphrased messages in the `eval-paraphrases.json` format, about half rules; about 7 replay cases (rule, project, action, expected result). No names or copied sentences.
- Status: done 2026-12-06 (7 replay cases: 4 ignored, 2 wrong-project, 1 over-applied; 100 messages, 50 rules or facts, 10 updates; local only)

#### 6.2b `replay.ts` and the two experiments

- Files: `plugins/cmem/scripts/replay.ts`, `plugins/cmem/scripts/model-compare.ts`, their tests with synthetic fixtures only
- The builder never reads `data/`; the main thread runs the experiments over the 6.2a sets and records only counts.
- Status: done 2026-12-06

### 6.3 README and install

- Files: `README.md`
- Acceptance:
  - The README covers install from the marketplace, setting the key with `cmem-key`, hard and soft rules, the pane, `/cmem-review`, `/cmem-stats` and turning the classifier off.
  - It says what is sent to OpenRouter, and that every call asks only for endpoints that do not train on prompts (`data_collection: "deny"`) and, as Q10 decides, keep none (`zdr: true`). It explains how to set the same in the OpenRouter account's privacy settings, including turning off Safety Retention endpoints. It names the models picked in step 1.4, links the model report, and says how to rerun the comparison.
  - It says that auto-memory notes are never changed by CMem on its own, and how clash offers work. Steps 7.1 and 8.1 add their own README sections.
  - It holds no personal details.
  - A clean install that follows it works on Windows.
- Size: S
- Status: done 2026-12-06

## Phase 7: CMem-only trial

Status: done 2026-12-08
Gate: the user turns CMem-only mode on, then works on CMem alone for the trial's length (Q11). At its end the user reads the 6.1 stats report for the trial weeks and either keeps CMem-only (`/cmem-only keep`) or restores auto memory (`/cmem-only off`). Before the trial starts, a restore is shown working once on the real machine.

### 7.1 CMem-only mode: backup, switch and restore

This sits after Phase 6 rather than right after steps 5.1 and 5.2, because the trial ends with step 6.1's stats report and "proven" also rests on step 6.2's replay. It needs the review (5.1) and the clash check (5.3) done, so the notes' rules exist before the notes stop loading.

- Files: `plugins/cmem/scripts/cmem-only.mjs`, `plugins/cmem/hooks/register.tsx`, `plugins/cmem/src/pane.tsx`, `plugins/cmem/src/pane-actions.ts`, `plugins/cmem/test/cmem-only.test.ts`, `README.md`
- Design: Technical implementation (CMem-only mode), High-level design (the CMem-only trial, `cmem-only.json`, `backup/`), Screens (CMem-only)
- Acceptance:
  - CMem-only is only ever started by the user, through the pane's Turn on (with the confirmation Screens describes) or `/cmem-only on`. Nothing turns it on by itself.
  - `test/cmem-only.test.ts` runs the script with `HOME` and `USERPROFILE` set to a temp folder holding two projects' memory folders (notes and `MEMORY.md`) and a `settings.json` with other keys. It covers:
    - `on`: the backup holds every note and `MEMORY.md` with a manifest whose hashes equal the originals; `autoMemoryEnabled` is `false`; every other settings key is unchanged; no note file changed (hashes before and after are equal).
    - A copy that fails its read-back check (simulated) stops `on` before the switch: the setting is untouched and the reason is printed.
    - `off` after the old value was absent, and after it was `true`: the key goes back to absent or `true`.
    - `off` after one note was deleted and another changed during the trial: both are put back, the changed one is first kept in `displaced/`, and every hash equals the manifest. A note added during the trial is left alone.
    - `off` with `~/.claude/cmem/rules/` deleted and `offers.json` corrupt still works, and so does `node <backup>/restore.mjs off`.
    - `on` twice is a no-op that says it is already on; a project settings file with `autoMemoryEnabled: true` gives the warning.
    - A `settings.json` that does not parse stops the script with nothing changed.
  - On the real machine, after `on`, a new `claude` session's `/memory` shows auto memory off, and the pane's status line says CMem-only. Then `/cmem-only off` and a new session show it on, and the script prints "all N hashes equal". Then `on` again for the trial.
  - `/cmem-only status` prints the state, the backup's timestamp and path, the trial day, and the notes counted.
  - The README section says what CMem-only does, that Claude writes no new auto-memory notes during it, where the backup is, and the restore commands, including the one that works with CMem uninstalled.
- Size: M
- Status: done 2026-12-06 (real-machine round trip by the main thread)

## Phase 8: Remove migrated notes when the user chooses

Status: done 2026-12-08
Gate: the user tries Remove and Restore on one proven note.

### 8.1 Remove migrated notes when the user chooses

This was step 6.4. It comes after the Phase 7 gate, because "proven" rests on step 6.2's replay and a kept CMem-only trial.

- Files: `plugins/cmem/src/note-remove.ts`, `plugins/cmem/src/pane-actions.ts`, `plugins/cmem/src/pane.tsx`, `plugins/cmem/test/note-remove.test.ts`, `README.md`
- Design: Technical implementation (auto-memory notes), High-level design (migrating a note and removing it), Screens (Rules)
- Acceptance:
  - For each migrated note the pane shows whether CMem has proved it, as Technical implementation defines: its replay case passed (`proof.json`), the trial ended with Keep, and its rule logged no `rule_repeated` during the trial. It also shows how often the rule fired during the trial. A note in clash is never shown as proved. After a restored trial no note is proven until a later trial is kept.
  - "Remove note" on one note and "Remove all proven" are always started by the user; nothing removes a note on its own. Removing a note that is not proven needs a second confirmation that says so. "Remove all proven" skips notes that are not proven.
  - Before removing, CMem checks that the note's hash equals the one in the review's raw store. If it does not, the pane shows the new text and nothing is removed.
  - Remove deletes the note file and its `- [Title](file.md)` line in that project's `MEMORY.md`, leaving every other line byte for byte. A copy of both, with the line's position, goes to `~/.claude/cmem/removed/<project-key>/`, and a `note_removed` event is written.
  - Restore, one click per removed note in the pane, puts the file back and the line back in its place (at the end if the index has changed since), and writes `note_restored`.
  - `test/note-remove.test.ts` uses a temp memory folder and covers delete, keep (declined, or not proven without the second confirmation), a changed note, and restore.
  - The README section says how Remove and Restore work, and that the CMem-only backup is a second copy.
- Size: M
- Status: done 2026-12-06

### 8.2 Fixes from the user's first live test

The user's first live test on 2026-12-06 found three problems. Save showed "CMem could not do that". This is the Windows rename bug that 8-fix fixes, and the failed writes left `*.tmp-*` files in the store. A prompt saying "remember to …" made no offer: the event log has `classify_timeout`, and step 6.2 measured the primary model's worst call at 3046 ms. The user also asked for spacing between the pane's sections and a UX and UI review to make the pane much better.

- Size: M
- Status: done 2026-12-06

#### 8.2a Classifier timeout off the prompt's path

- Files: `plugins/cmem/src/classify.ts`, `plugins/cmem/test/classify.test.ts`
- Acceptance:
  - Live capture runs after the prompt has entered (`register.tsx`, `void runCapture`), so a longer wait never holds the user up. `CLASSIFY_TIMEOUT_MS` becomes 8000. A timeout still makes no offer and logs one `classify_timeout`.
  - `test/classify.test.ts` passes with the new value.
- Status: done 2026-12-06

#### 8.2b-ui Pane UX and UI pass

- Files: `plugins/cmem/src/pane.tsx`, its tests and the pane screenshots (as step 4.3 made them); `pane-actions.ts` only where the layout needs data it does not yet have.
- Design: Screens (UX and UI)
- Acceptance:
  - There is a blank line between the pane's sections: the header, the tabs, the current item, its actions and the list.
  - At 100 columns or more nothing important is cut off: the header line fits, and long rule texts in the list wrap or are shortened with the full text on the current item.
  - With many offers (99 after the note review), the list is compact and easy to scan. There is no repeated "Offer N of 99:" prefix, and where the offer records where it came from, the user can tell live offers from ones made from notes.
  - It keeps every existing action and the keyboard and click paths of step 4.2. It adds no new feature beyond the layout.
  - The 4.3 states are redrawn at 60 and 110 columns and shown to the user on a review page.
- Status: done 2026-12-06

### 8.3 Fixes from the real-engine test

The user asked for CMem to fully work and be tested for real, not in shadow mode. A test in real headless Claude sessions (a temp home and store, the plugin loaded with `--plugin-dir`, the real OpenRouter classifier) showed that capture, Save and injection worked, but a hard rule saved from a live offer refused every Bash call. The classifier had given `tools: ["Bash"]` with a blank `match`, which matches on the tool name alone, so `ls build` was refused. A blank `tools` and `match` gave a rule that could not be enforced, and a rule about `git push --force` came back `always: true`.

- Files: `plugins/cmem/src/match.ts`, `src/capture.ts`, `src/or-request.ts`, `src/pane-actions.ts`, `test/match.test.ts`, `test/guard.test.ts`, `test/clash.test.ts`
- Acceptance:
  - A blank `match` is no pattern. A draft on Bash without a pattern gets one built from its words, each word as a whole token, so `git push --force` does not match `git push --force-with-lease`. A draft with a pattern and words is never `always`.
  - Make hard is offered only for a `when` with a pattern, or on tools other than Bash, Edit, Write and Read.
  - The classifier prompt (version 3) asks for a narrow pattern and for `always` only for rules about every request.
  - In real headless sessions: a captured "never run rm -rf" rule saved as hard refuses `rm -rf build` (`rule_denied`, `build/` kept) and lets `ls build` run; a `git push --force` rule refuses `--force` and lets `--force-with-lease` push; a soft rule is injected on a matching prompt (`rule_injected`) and followed.
- Size: M
- Status: done 2026-12-06

### 8.4 Review sorts notes about tools, one-off orders and notes already covered

The user asked why notes about how their own plugin's goal runs should work came out as project rules. Auto-memory saves a note in the folder of the project where the chat happened, and the review (5.1) took that folder as the rule's scope. Its prompt could only choose "one repository" or "every project". It had no outcome for a note about a tool the user builds, for an order meant for one run, or for a note the user's CLAUDE.md already says or contradicts. Of the 61 pending offers about 18 were about the user's tooling, 7 were one-run orders, 3 were duplicates and 2 contradicted the global CLAUDE.md. The user chose the full fix and a re-run, and chose to drop the tool notes rather than list them.

- Files: `plugins/cmem/src/or-request.ts`, `src/review.ts`, `src/instructions.ts` (new), `src/pane-actions.ts`, `src/pane.tsx`, `test/review.test.ts`, `test/instructions.test.ts` (new)
- Acceptance:
  - Review prompt `r4` has a new required field `about`, with one of these values:
    - `rule`: a lasting rule for one repository or for every project. It is scoped as before.
    - `tool`: how a plugin, skill, script or agent workflow the user builds should behave.
    - `once`: an order for one run, step, phase or review.
  - It also has a new required field `covered`, with one of these values:
    - `no`;
    - `covered`: the user's instructions already say this;
    - `contradicts`: the instructions now say otherwise.
  - A note whose `about` is not `rule`, or whose `covered` is not `no`, gets no offer. Its manifest entry is `skipped` with the reason `tool`, `once`, `covered` or `outdated`. The answer is cached as before. The cache key adds a hash of the instructions text, so a changed CLAUDE.md makes notes be asked again.
  - The instructions are read by `src/instructions.ts` and passed to the review call under an "Instructions the user already has" heading:
    - The files are `~/.claude/CLAUDE.md` and the note's project `CLAUDE.md`, when the project folder can be found.
    - `@path` imports are followed: relative to the file, `~` expanded, at most 3 levels deep, each file read once, and a missing file skipped.
    - The whole text is capped at 40,000 characters, and the project's file is kept first when the text is cut.
    - Only files that exist are read. Nothing is written.
  - The `offers` stage merges duplicates:
    - Rule drafts whose text is the same after lowercasing and removing punctuation and extra spaces, or whose word sets overlap by 80% or more, become one offer.
    - When they came from two or more projects, the offer is scoped to the user in every project.
    - The offer keeps every source note in `sourceRefs`, so step 8.1's note states still find each note.
  - Running `offers` again after `classify --reprocess` changes only offers from earlier review results that are still pending:
    - it drops those that are no longer made;
    - it keeps those still made, with the same id.
    - Saved rules, dismissed offers, clash offers and offers captured from chat are not touched.
  - The pane's review line counts the skipped notes by reason ("18 about your tools · 7 one-off · 4 already in CLAUDE.md · 2 out of date") on one line. The pane's layout is otherwise unchanged.
  - Tests:
    - `test/instructions.test.ts` uses a temp home and covers the imports, the depth limit, a loop, a missing file and the cap.
    - `test/review.test.ts`, with a fake classifier, covers each skip reason, the cache key changing with the instructions, the merge across two projects and a re-run keeping saved and dismissed offers.
  - Live, after landing, on the real store: `offers.json` is backed up to `backup/`, then `classify --reprocess` and `offers` run over the raw notes (cost cap $0.50). The counts by reason and the new pending offers are reported on an HTML page. The hashes of the auto-memory files are unchanged.
- Size: M
- Status: done 2026-12-06

### 8.5 Live capture points tool rules at the tool, and warns on a clash with CLAUDE.md

The user asked that a rule they state about their own plugin, skills or commands lead to a change in that tool, not to a new rule, and that CMem never quietly save a rule that goes against their instructions. This step builds on 8.4 and uses the same `about` and `covered` fields and the same `src/instructions.ts`.

- Files: `plugins/cmem/src/or-request.ts`, `src/capture.ts`, `src/classify.ts`, `src/pane-actions.ts`, `src/pane.tsx`, `test/capture.test.ts`
- Acceptance:
  - The live classifier prompt (the next version after v3) asks for `about` and `covered`, as in 8.4. It is given the global and project instructions from `src/instructions.ts`. Those files are read once per session and again when one of them changes, so the 8 s timeout and fail-open still hold.
  - `about: tool` makes no rule offer. The pane shows one notice: "This is about how your own tool works. Change the tool instead of saving a rule." with the remark's text, **Copy text** and **Dismiss**. It logs a `tool_note` event with no prompt text.
  - `about: once` and `covered: covered` make no offer, and log `not_offered` with the reason.
  - `covered: contradicts` still makes the offer, because a rule stated live may be a deliberate change. The offer shows one warning line, "This goes against your CLAUDE.md", and Save asks first: **Save anyway** or **Cancel**.
  - Tests in `test/capture.test.ts` use a fake classifier and cover each of the four outcomes. One more test checks that, with no instructions files, capture behaves as before.
  - Live, in a real headless session (temp home, `--plugin-dir`): a remark about how a skill should behave gives the tool notice; a remark that contradicts a line in the temp `CLAUDE.md` gives the warning.
- Size: M
- Status: done 2026-12-06

### 8.6 Headless sessions are not heard (Q13 B)

The user answered Q13 B: prompts from non-interactive sessions (`claude -p`, SDK runs, builders started by a goal run) are not classified. Each one was a paid call, and its offer was never the user's own rule.

- Files: `plugins/cmem/src/capture.ts`, or the `prompt.submit` hook that starts capture, and `test/capture.test.ts`
- Acceptance:
  - In a session the engine reports as headless or non-interactive, capture makes no classifier call and no offer, and logs no event. To find the signal, grep the engine's types for `headless`, the session's surface, or its entry point. If there is no reliable signal, use `CLAUDE_CODE_ENTRYPOINT` from `$.env`, and name the values it treats as headless in a comment.
  - Hard and soft rules still apply in headless sessions. Only listening stops.
  - With `CMEM_HEAR_HEADLESS=1` set in the session's environment, headless sessions are heard as before, so the real-engine tests of 8.3 and 8.5 still work. This is the only switch, and the README mentions it in one line.
  - Tests: a headless session makes no call; an interactive one does; a headless one with the switch set does.
- Size: S
- Status: done 2026-12-06

### 8.7 Rule edits and retirements are logged (Q14 B)

The user answered Q14 B. The Rules tab's Edit, Make hard or soft, and Retire each log an event, so the stats report and the activity list show them.

- Files: `plugins/cmem/src/pane-actions.ts`, the event types (grep `rule_injected` for where event types are declared), `test/pane-actions.test.ts`
- Acceptance:
  - Two new event types:
    - `rule_edited` carries the rule id and `change: "text" | "hard" | "soft"`;
    - `rule_retired` carries the rule id.
  - Neither event holds the rule's text. Each is logged once per change that succeeds, and never when the change fails.
  - The High-level design's event list names both types.
  - The activity list shows "edited" and "retired" lines in the style it already uses for "saved".
  - Tests: each of the three buttons logs its event once, and a failed save logs nothing.
- Size: S
- Status: done 2026-12-06

### 8.8 Review tells tool and one-run notes from rules

The live re-run of 8.4 found that the review model answered `about: rule` for every note, so 17 of the 34 new offers were about the user's own tools or one run. A first fix at Opus high (prompt `r5`, `about` asked first, and the user's own tools listed in the prompt) brought this to 4 offered with 2 real rules lost. The user chose one more try, with worked examples in the prompt.

- Files: `plugins/cmem/src/or-request.ts`, `src/own-tools.ts` (new), `src/review.ts`, `hooks/register.tsx`, `test/own-tools.test.ts` (new)
- Acceptance:
  - The user's own tools are found without naming any plugin: home skills and commands, and plugins from local marketplaces or checked-out repos. They go into the review prompt and its cache key.
  - Any worked examples in the prompt are invented and generic. None is drawn from the user's notes.
  - On the labelled set of 34 new-note offers (kept only under `~/.claude/cmem/review/eval/`), the median of 3 runs offers at most 3 of the 17 tool or once notes and loses at most 1 real rule.
  - Cost cap: $0.60 of OpenRouter spend for the step in total.
  - Plugin tests and `claude plugin validate` pass, and the keyscan is clean.
- Result 2026-12-06: `r5` (commit 7880526) is kept. Its 3 runs offered 5, 4 and 3 of the 17 tool or once notes, and lost 0 real rules in each. Worked examples (`r6`) made it worse in every variant tried, offering 6 to 11. Spend was about $0.38.
- Size: M
- Status: done 2026-12-06 (the user accepted `r5`: a median of 4 of the 17 offered, against a target of 3, with no real rule lost)

### 8.9 Clash offers come from the latest run only

Clash offers grew from 20 to 46 over the re-runs of 8.4 and 8.8. The clash check answers a little differently each run. Each new note and rule pair it finds becomes a new offer, and `clashes.json` makes sure no offer is ever made twice, so pending offers only ever pile up. The user chose to keep the latest run only.

- Files: `plugins/cmem/src/review.ts` (the clash stage and `addClashOnce`, ~286-315 and ~1234-1360), `test/review.test.ts`
- Acceptance:
  - When the clash stage asks again about a project group, it removes that group's pending clash offers of kind `rule` or `note` that this answer did not make again. It also removes their records from `clashes.json`, so the same clash can be offered again later. To know an offer's group, each record stores the group it came from.
  - The following are never touched:
    - offers the user saved or dismissed, with their records;
    - `differs` offers from `note-check.ts`;
    - offers from live capture or from notes;
    - groups whose answer came from the cache.
  - A clash the latest answer makes again keeps its offer id.
  - Tests in `test/review.test.ts`, with a fake classifier:
    - a re-asked group drops a pending clash it no longer finds and keeps one it finds again;
    - a dismissed clash stays dismissed;
    - another group's offers are not touched.
  - Live: run `clash --reprocess` once on the real store. The pending clash offers number no more than one run's answer.
- Size: S
- Status: done 2026-12-06

### 8.10 No CMem-only Restore button in the pane

The user's answer to Q18: no Restore button or anything like it; `/cmem-only off` turns auto memory back on. The per-note Restore for a removed note (step 8.1) is a different feature and stays.

- Files: `plugins/cmem/src/pane.tsx` (`drawCmemOnly`, `cmemOnlyLines`, `PaneHandlers`), `plugins/cmem/src/pane-actions.ts` (`restoreCmemOnly`), `test/pane.test.tsx`, `test/pane-actions.test.ts`, `README.md`
- Acceptance:
  - While the trial is on, the CMem-only row shows only **Keep**. Once it is kept, there is no row. No handler runs `off` from the pane.
  - The trial-end lines read "Trial ends today: open the stats, then Keep, or /cmem-only off" and "Trial ended on <date>: Keep, or /cmem-only off".
  - The "Restore failed" status for a failed `off` stays.
  - The README names `/cmem-only off` and the terminal command, and no pane button.
  - The full suite passes locally (`claude plugin test plugins/cmem`), and validate passes.
- Size: S
- Status: done 2026-12-06

### 8.11 Clearer pane words, clash choices and Activity details

From the user's v0.2.0 review: "Make hard" was unclear, the update and clash choices did not say what each keeps, and an Activity row showed no details.

- Files: `plugins/cmem/src/pane.tsx`, `src/pane-actions.ts`, `src/note-check.ts`, `src/store.ts`, `types/index.d.ts`, and their tests
- Acceptance:
  - The words are **Block if broken**, **Save as blocking** and **Stop blocking**, and the tag is `● blocks`. On an update offer the choices are **Use new**, **Keep both** and **Keep old**, with a hint line.
  - A note clash has four choices: **Both apply**, **Use the note**, **Merge** and **Keep the rule**, with a hint line. Merge edits one rule under a label that says what it replaces.
  - An Activity row can be selected, and shows a **Details** block under it.
  - The suite passes locally.
- Size: M
- Status: done 2026-12-06

### 8.12 Classifier waits less, and its errors say what to do

A rule the user typed got "classifier error … timed out". A probe found random upstream stalls of 8 s on calls that otherwise take 2.5 s. The key and the request size were not the cause.

- Files: `plugins/cmem/src/classify.ts`, `src/or-request.ts`, `src/capture.ts`, `src/events.ts`, `src/pane.tsx`, `src/pane-actions.ts`, `hooks/register.tsx`, `types/index.d.ts`, their tests, README, CHANGELOG
- Acceptance:
  - The request is hedged: the fallback model is also asked after 4 s, the first good answer wins, and the cap is 15 s. Providers are sorted by latency within the privacy settings.
  - The header error can be clicked. It opens Activity on the error, which shows what happened, the cause and what to do, plus **Try again**. The missed prompt is held in memory only.
  - The status line shows "CMem: checking for a rule…". A toast says when a rule was heard, or when a prompt could not be checked.
  - The suite passes locally (301), and validate passes.
- Size: M
- Status: done 2026-12-06

### 8.13 A rule Claude already wrote into CLAUDE.md or memory is not offered again

The user's answer (2026-12-06): keep both. Short behaviour rules live in CMem, long policies stay in CLAUDE.md, and everything still works when CMem is off. When Claude, in the same turn, writes the rule the user just stated into CLAUDE.md or a memory note, CMem should not offer a duplicate.

- Files: `plugins/cmem/src/capture.ts`, a turn-end hook in `hooks/register.tsx`, `src/pane.tsx`, `test/capture.test.ts`
- Acceptance:
  - At the end of the turn, if a pending live offer's prompt came in that turn, and Claude edited or wrote a `CLAUDE.md` file or a file under the project's memory folder in that turn, CMem checks whether the new text covers the offer. The check is a word-overlap test first, then one classifier call only when the overlap is unclear.
  - A covered offer shows as "Covered by CLAUDE.md" (or "Covered by a memory note"). It offers **Save in CMem too** and **Dismiss**, and is not counted as a false offer.
  - With no such edit, offers behave as before. CMem changes no CLAUDE.md or memory file.
  - Tests use a fake classifier: an edit that covers the rule; an edit about something else; no edit.
  - The suite passes locally, and a CHANGELOG line is added under Unreleased.
- Size: M
- Status: done 2026-12-08

### 8.14 Activity shows what triggered a row, the real error, and Edit after a clash choice

From the user's review of v0.2.0 (questions 4, 7, 8 and 9): after a clash choice they want to edit the result; they could not see what triggered an Activity row; and an error's details did not show what OpenRouter said. The no-key case already works (header "key not set · capture off" and a notice with the key command), so it needs no change.

- Files: `plugins/cmem/src/events.ts`, `src/capture.ts`, `src/classify.ts`, `src/pane-actions.ts`, `src/pane.tsx`, `hooks/register.tsx`, `types/index.d.ts`, their tests, CHANGELOG
- Acceptance:
  - After **Both apply**, **Use the note**, **Merge** or **Keep the rule**, the pane shows the rule that resulted, with an **Edit** button that opens the usual edit field for it.
  - An offered or saved row's Details show **Heard in:** with the offer's stored excerpt. A refused row shows **Tool:** and **Command:** (masked, at most 120 characters). An added row shows **Matched:** with the words that matched.
  - A classifier error's **What happened** includes OpenRouter's `error.message` from the response body, masked and capped; still no key and no prompt text.
  - Old events without the new fields still show as before.
  - Tests cover each new field, the masking and the clash result's Edit. The suite passes locally, validate passes, and a CHANGELOG line is added under Unreleased.
- Size: M
- Status: done 2026-12-06

#### 8.14-ui Clash result with Edit, and the Details lines

Opus high: the pane layout after a clash choice and the new Details lines, with screenshots on a review page.

- Status: done 2026-12-06

#### 8.14-fn Event fields and the error message

Opus medium (it touches prompt text and personal data, so it stays on Claude): the new fields on `rule_denied` and `rule_injected`, OpenRouter's error message in the detail, and the tests.

- Status: done 2026-12-06

### 8.15 Ask Claude to improve a rule while editing; a clearer edit

From the user's review of 8.14: in the offer's Edit the rule's text shows twice (the quote and the field), so it is unclear what is being edited; and they want to ask Claude in words to change a rule ("simplify it", "make it apply after any finished task") instead of retyping it.

- Files: `plugins/cmem/src/improve.ts` (new), `src/pane.tsx`, `src/pane-actions.ts`, `hooks/register.tsx`, `types/index.d.ts`, `test/improve.test.ts`, `test/pane.test.tsx`, CHANGELOG
- Acceptance:
  - While a rule is being edited (an offer's Edit, the Rules tab's Edit, the clash result's Edit, Merge) its text shows once, in the field, under "Edit the rule, then Save:".
  - Under it, a second field "Ask Claude to change it:" with **Ask**. It calls `$.model.complete` (the user's own Claude Code session; model `sonnet`, effort low, 30 s timeout, at most 400 tokens), with the rule's text and the request, keys masked first.
  - While waiting the pane shows "Asking Claude…". The answer (quotes stripped, whitespace collapsed, capped at the rule's maximum length) goes into the edit field, with a dim "Was:" line and "Claude's version, not saved yet: Save, change it, or ask again." Nothing is saved until **Save**; Save keeps the existing paths, including the clash check.
  - A failed or empty answer shows "Claude could not answer (<reason>). The rule is unchanged."
  - Tests use a fake `complete`: the prompt holds the masked rule and the request; the answer is cleaned; an error leaves the rule unchanged; the pane shows the proposal and saves it only on Save. The suite passes locally, validate passes, and a CHANGELOG line is added under Unreleased.
- Size: M
- Status: done 2026-12-06

#### 8.15-ui The edit block and the Ask field

Opus high: one edit block for the four places, the Ask field, the waiting, proposal and failure lines, with screenshots on a review page.

- Status: done 2026-12-06

#### 8.15-fn The request to Claude

Opus medium (it sends rule text to a model, so it stays on Claude): `src/improve.ts`, the handler in `hooks/register.tsx` and the tests.

- Status: done 2026-12-06

#### 8.15-fix More room in the edit block

From the user's review of 8.15: "it's all too condensed again", and the Ask field should leave more space, multi-line. Opus high: each label on its own line; the edit field and the Ask field full width with at least 3 rows; blank lines between the parts; while editing only Save and Cancel edit (or Cancel merge) show, and less needed lines are hidden so every edit view fits the 24-row pane at 60 and 100 columns.

- Status: done 2026-12-06

### 8.16 A simpler clash review: no repeats, full texts, the clashing part marked, a suggested fix

From the user's look at the clash offers: the rule is cut off, so the clashing part cannot be seen; CMem should mark it and suggest an updated rule to accept in one press; and many offers repeat what was already decided.

- Files: `plugins/cmem/src/note-check.ts`, `src/resolve.ts` (new), `src/review.ts`, `src/pane.tsx`, `src/pane-actions.ts`, `hooks/register.tsx`, `types/index.d.ts`, `test/note-check.test.ts`, `test/resolve.test.ts`, `test/pane.test.tsx`, CHANGELOG
- Acceptance:
  - A rule saved from a note makes no `differs` offer when only punctuation, letter case, its trigger words or its `instead` differ from the review's draft; such offers already pending are removed.
  - A clash offer shows the whole note and the whole rule (no two-row cut), with the clashing words of each marked, and a "Why:" line.
  - CMem asks Claude once per clash offer (`$.model.complete`, model `opus`, effort low, 30 s, at most 600 tokens, keys masked) for the clashing quote in each text, the reason and a proposed rule; the answer is cached by offer id under `review/resolutions/`, so it is asked once. While it waits the pane says "Claude is reading this clash…"; a failure or a quote not found in the text leaves the view as before, unmarked.
  - "Suggested rule:" shows the proposal, and **Accept suggestion** is the first, primary button: it saves like Merge with that text. **Edit** opens Merge with it prefilled; the other choices stay.
  - Tests: no offer for punctuation or `when` differences, pending ones removed; the request holds masked texts; the answer is cleaned and cached; quotes not found are dropped; the pane marks the quotes, shows the suggestion and Accept saves it. The suite passes locally, validate passes, CHANGELOG lines under Unreleased.
- Size: M
- Status: done 2026-12-06

#### 8.16a No repeated differs offers

Main thread (Opus high): `sameAsDraft` compares only what the pane shows; a rule that now reads as migrated loses its pending `differs` offer.

- Status: done 2026-12-06

#### 8.16-fn The suggested fix

Opus medium (it sends rule and note text to a model, so it stays on Claude): `src/resolve.ts`, the cache, the handlers in `pane-actions.ts` and `register.tsx`, the tests.

- Status: done 2026-12-06

#### 8.16-ui The clash view

Opus high: full texts, the marked quotes, "Why:", the suggested rule and Accept suggestion; real terminal screenshots at 60 and 100 columns on a review page.

- Status: done 2026-12-06

### 8.17 Activity that says which chat, which rule and why

From the user's look at the Activity tab: it is unclear whether a rule matched, which chat a row came from, and what is going on; every open chat's events are mixed together.

- Files: `plugins/cmem/src/events.ts`, `hooks/register.tsx`, `src/pane-actions.ts`, `src/pane.tsx`, `types/index.d.ts`, `test/events.test.ts`, `test/pane-actions.test.ts`, `test/pane.test.tsx`, CHANGELOG
- Acceptance:
  - Every event written from now on carries the chat's session id (`$.session.id()`, read once per session) and the project folder's name; older lines without them still parse.
  - Each Activity row names its chat: the project folder and the time of that chat's first event, "this chat" for the current one, "earlier chat" for old lines without a session.
  - A **This chat / All chats** switch on the Activity tab, This chat first; the choice is kept for the session.
  - An "added" row shows the matched words on the row itself (`added 2 rules · matched: push, deploy`, or `· every prompt` for always rules); its details list each rule's whole text, wrapped, with the word that brought it in.
  - A rule's "When:" line lists both its words and its tools (`Prompts that mention push, deploy; Bash commands that mention …`), and "Every prompt" for an always rule.
  - Leftover `events.jsonl.tmp-*` files older than a minute are removed when a session starts.
  - Tests: the session and project on new events; old lines parse; the chat label; the switch filters; the matched words on the row; `whenWords` with words and tools. The suite passes locally, validate passes, CHANGELOG lines under Unreleased; real terminal screenshots at 60 and 100 columns on a review page.
- Size: M
- Status: done 2026-12-06

#### 8.17-fn The session on each event

Opus medium: the session and project fields, the tmp cleanup, `whenWords`, the row and filter data in `buildPaneModel`, and their tests.

- Status: done 2026-12-06

#### 8.17-ui The Activity tab

Opus high: the chat label, the switch, matched words on the row, the whole rule texts in the details; screenshots.

- Status: done 2026-12-06

### 8.18 The live classifier tells a bug report from a rule

From the user's trial: CMem offered to save a rule from a prompt that reported a bug in CMem and asked for a fix. Waits for the user's ok.

- Files: `plugins/cmem/src/or-request.ts`, `src/capture.ts`, `hooks/register.tsx`, `test/own-tools.test.ts`, `test/or-request.test.ts`, CHANGELOG
- Acceptance:
  - The live prompt gets the user's own tools list (as review prompt `r5` does) and the repo's name, and says that a bug report, a feature request or a request to fix something now is not a rule; a complaint that Claude broke a saved rule still is.
  - `test/own-tools.test.ts` asserts the live prompt now holds the own-tools heading.
  - A sample check of 20 prompts (10 bug reports or requests, 10 rules) on the live models, about $0.05, cap $0.20: no bug report offered, no rule lost.
- Size: S
- Status: done 2026-12-06

### 8.19 The pane draws fast

From the user's trial: the pane is very slow. Each draw re-reads the rules, the whole event log, the settings and, for each of about 50 rules from auto-memory notes, the note (hashed, often twice) and its cached review answer, every read a round trip through the engine. The user asked whether a server should replace the pane; decided 2026-12-06: no server, fix the reads.

- Files: `plugins/cmem/hooks/register.tsx`, `src/note-check.ts`, `src/events.ts`, `src/store.ts`, `src/mod-fs.ts`, their tests, CHANGELOG
- Acceptance:
  - The draw keeps the parsed rules, events and settings in module memory and re-reads a file only when its size or `mtimeMs` changed (`$.fs.stat`, or one `$.fs.list` per folder) or after CMem's own write to it.
  - The note check runs once per session and again only when a rule from a note is added, changed or retired, or the review's answers change; a draw in between uses its result and reads no note.
  - With nothing changed, a redraw makes at most 5 `$.fs` calls; a test counts them with a fake fs holding 50 rules from notes.
  - Each draw's time and `$.fs` call count go to a debug line (not the event log, nothing on screen). The `$.fs` calls per redraw with the 50-rule fake, before and after, are written here: before 270, after 3 (three folder listings: the store root, `rules/`, `review/`).
  - Leftover `offers.json.tmp-*` and `rules/**.tmp-*` files older than a minute are removed when a session starts, as 8.17 does for the event log.
  - The suite passes locally, validate passes, a CHANGELOG line under Unreleased. The pane looks the same.
- Size: M
- Status: done 2026-12-06

### 8.20 Saving is quick and the pane shows it is working

From the user's trial after 8.19: Save, Dismiss and Retire may still lag, and nothing shows that CMem is busy. The user asked for faster actions or a sign that something is in progress (2026-12-06). Every CMem write is a temp file plus a rename, and `$.fs` has no rename, so on Windows each rename starts Windows PowerShell (`src/mod-fs.ts:93` `renameArgv`). Measured on the user's PC: 270 to 430 ms per PowerShell `Move-Item`, 17 to 23 ms per `cmd /d /v:off /c move /y` with backslash paths (paths with spaces work; forward slashes fail with exit 1; a missing source gives exit 1).

#### 8.20-fn Rename through cmd on Windows

- Files: `plugins/cmem/src/mod-fs.ts`, `plugins/cmem/test/store.test.ts`
- Acceptance:
  - On `win32`, when both paths are made only of ASCII letters, digits, space and `_ . - ~ +`, a drive letter with `:` and `\` or `/`, the rename runs `cmd /d /v:off /c move /y <from> <to>` with `/` turned into `\`. Any other path uses the PowerShell `Move-Item` as before, so no path is ever read by cmd as code.
  - If the cmd move exits non-zero, the rename tries the PowerShell `Move-Item` once; only if that fails too does it throw, with the PowerShell result in the message.
  - POSIX keeps `mv -f --`.
  - Tests: the cmd argv for a path with a space; a path with `%`, `&`, `'` or a non-ASCII letter goes to PowerShell; the fallback after a cmd failure; the existing quoting tests still pass.
- Size: S
- Status: done 2026-12-06

#### 8.20-ui The pane shows what is running

- Files: `plugins/cmem/src/pane-actions.ts`, `plugins/cmem/src/pane.tsx`, `plugins/cmem/types/index.d.ts`, `plugins/cmem/test/pane.test.tsx`
- Acceptance:
  - While a pane action runs (Save, Edit and save, Save as hard, Dismiss, Replace, Keep both, Keep old, Both apply, Use note, Merge, Keep rule, Retire, Restore, Remove note, Remove all proven), the pane's top line shows a dim `Saving…`, `Dismissing…`, `Retiring…`, `Restoring…` or `Removing…` at its right, cleared when the action ends, also when it fails.
  - A second press on any offer action while one runs does nothing (as 8.x `oneAtATime` already does per offer).
  - Tests: the word shows while a held action runs and is gone after it ends, and after it throws.
  - Screenshots of a real terminal session at about 160 and 100 columns, with the word showing, on a review page.
- Size: S
- Status: done 2026-12-06 (with 8.20-fn a save takes about 20 ms, so the word shows too briefly for a screenshot; the drawn top line, wrapped at a narrow width, is checked in `pane.test.tsx`)

### 8.21 Activity details say what triggered and what was added

From the user's trial after 8.20 (2026-12-06): "please format this better so I am clear what are you displaying - prompt, trigger, how you changed the prompt or similar". An added row's details listed `Matched:`, then each rule's `Rule:`, `Scope:`, `Kind:`, `When:` and `Fired` lines run together, so it was not clear which prompt set it off, which words matched which rule, or what CMem put into the prompt. The event keeps no prompt text (`hooks/register.tsx:677` `recordInjection`), while an offer keeps the first 200 characters of its prompt in `offers.json`.

#### 8.21-fn The event keeps a short prompt excerpt

- Files: `plugins/cmem/hooks/register.tsx`, `plugins/cmem/src/events.ts`, `plugins/cmem/src/capture.ts` (the event type), `plugins/cmem/test/inject.test.ts`
- Acceptance:
  - A `rule_injected` event gets `prompt`: the prompt's first 100 characters, whitespace collapsed, keys masked with `maskKeys`. It stays in the local event log only, as an offer's excerpt does.
  - A headless or meta prompt is kept the same way; nothing else about the event changes.
  - Test: an injected prompt with a fake key gives an event whose `prompt` is at most 100 characters and holds no key.
- Size: S
- Status: done 2026-12-06

#### 8.21-ui Details with a label column and a block per rule

- Files: `plugins/cmem/src/pane-actions.ts`, `plugins/cmem/src/pane.tsx`, `plugins/cmem/test/pane-actions.test.ts`, `plugins/cmem/test/pane.test.tsx`, CHANGELOG
- Acceptance:
  - Every detail line has a dim label in a 10-column gutter (`When`, `Trigger`, `Prompt`, `Matched`, `CMem did`, `Told`, `Offer`, `Heard in`, `Note`, `Reason` and the like), its text after it, and wrapped rows start under the text. `When` holds the time and the chat (`2026-12-06 23:48:05 · this chat`).
  - An added row: `Trigger` your prompt; `Prompt` the quoted excerpt (older events without one leave the line out); `Matched` all matched words; `CMem did` added N rules to your prompt under "CMem rules for this request"; then, after a blank row, one block per rule: `Rule 1` and its text in bold, `Do instead` when it has one, and dim lines with the words that brought this rule in, its scope, whether it blocks or is added, and its fired count, then what it listens for. Blocks are separated by a blank row.
  - A refused row: `Trigger` Claude's tool call (the tool); `Command`; `CMem did` refused the call; `Told` the refusal text Claude got (`denyText`); then the rule's block.
  - Tests with demo data in both test files; screenshots of a real terminal session at about 160 and 100 columns, an added row and a refused row opened, on a review page.
- Size: M
- Status: done 2026-12-07

### 8.22 No rules added to automatic messages

From the token check of 2026-12-08 (report item 3.1, chosen by the user): 43 of the 51 rule blocks that logged a prompt went into a `<task-notification>` message, not into something the person typed. The prompt hook (`hooks/register.tsx:923` `prompt.submit`) skips only slash commands (`input.command`).

- Files: `plugins/cmem/hooks/register.tsx`, `plugins/cmem/src/inject.ts`, `plugins/cmem/test/inject.test.ts`, CHANGELOG
- Acceptance:
  - A pure `isAutomatic(text, isMeta)` in `src/inject.ts` is true when `isMeta` is true, or when the text, leading whitespace left out, starts with `<task-notification>`, `<local-command` or `<command-`.
  - For such a prompt the hook adds no rule block and writes no `rule_injected` event; capture runs as before. Hard rules on tool calls (`tool.call`) do not change.
  - Tests: each of the three openings, with and without leading whitespace, and `isMeta` give no block; a typed prompt that mentions `<task-notification>` later in its text still gets its block.
- Size: S
- Status: done 2026-12-08

### 8.23 Each rule is added once per context

From the same check (item 3.2): 127 of 508 rule lines added (25%) were already in the context from an earlier prompt of the same chat.

- Files: `plugins/cmem/hooks/register.tsx`, `plugins/cmem/src/inject.ts`, `plugins/cmem/test/inject.test.ts`, CHANGELOG
- Acceptance:
  - The hook keeps, in module memory, a key for each rule it added in this context: the rule's id, text and do-instead, so a rule edited mid-chat is added again in its new words.
  - Matched rules whose key is already kept are left out before `buildRuleBlock`; when none are left, no block and no event. The `rule_injected` event lists only the rules added.
  - The kept keys are cleared on every `session.start` (start, clear, resume, compact) and after a `session.compact` of the main conversation (no `agentId`, trigger not `precompute`), so a rule comes back once it may have left the context.
  - Hard rules on tool calls do not change.
  - Tests: a rule matched by two prompts is added once; after a session start or a main compaction it is added again; a subagent's compaction or a `precompute` does not clear; an edited rule is added again.
- Size: S
- Status: done 2026-12-08

### 8.24 Rules with common trigger words get tighter triggers

From the same check (item 3.4): the words that set off most blocks are common single words (run 54, tests 49, APPDATA 30, prompt 29, design 27, UI 26, notification 23). The user wants the pane to show the rules that listen for such a word and suggest a more specific trigger, changed only with their OK for each rule. A rule's trigger words are `when.words`, matched whole-word and case-blind (`src/match.ts:67` `wordMatches`; a two-word trigger matches as a phrase); the pane edits only a rule's text today (`src/pane-actions.ts:1383` `updateRule`).

#### 8.24-fn Find broad words and suggest tighter ones

- Files: `plugins/cmem/src/broad.ts` (new), `plugins/cmem/src/pane-actions.ts`, `plugins/cmem/types/index.d.ts`, `plugins/cmem/test/broad.test.ts` (new), `plugins/cmem/test/pane-actions.test.ts`
- Acceptance:
  - A trigger word is broad when it is one word (no space) and either is on a fixed list in `src/broad.ts` (at least: run, test, tests, prompt, design, ui, notification, report, key, link, chat, verify, decision, spec, research, planning, plan, build, check, fix, file, page, review) or set off 10 or more `rule_injected` events in the last 14 days.
  - `broadRules(rules, events, kept, now)` lists each active rule with a broad word that is not kept, with its broad words and up to three suggestions: two-word phrases from the rule's text or do-instead that hold the broad word (the other word not a stopword), else the rule's other words with the broad one left out. A rule whose only trigger is broad and has no phrase gets no suggestion.
  - Pane actions: **Use** (replace the rule's words with the picked suggestion), **Save words** (words typed in a field, comma-separated), **Keep** (the broad word stays and is not shown again; kept per rule id and word in `<root>/broad-kept.json`). Use and Save words write `when.words` (and `when.match` when it was made from the words), refuse an empty word list on a rule with no tool, pattern or every-prompt trigger (toast "A rule needs at least one trigger word."), and log `rule_edited` with change `words`.
  - Tests with demo rules only: the list, the event count, phrase suggestions, the kept file, the three actions, the empty-words refusal.
- Size: M
- Status: done 2026-12-08

#### 8.24-ui Review common triggers on the Rules tab

- Files: `plugins/cmem/src/pane.tsx`, `plugins/cmem/test/pane.test.tsx`, CHANGELOG
- Acceptance:
  - With any broad rule, the Rules tab shows a line above the filter: `N rules listen for common words [ Review ]`.
  - Review shows one rule at a time, as the clash review does: its text, `Listens for` its words with the broad ones marked, each suggestion as a button, `[ Edit words ]` (a field filled with the words), `[ Keep ]` and `[ Next ]`, with a count (`2 of 7`). Nothing changes without a press.
  - Tests with demo data; screenshots of a real terminal session at about 160 and 100 columns, the review open, on a review page.
- Size: M
- Status: done 2026-12-08

## How this plan is run

1. **Status** is the mark on each step's `- Status:` line and on each phase's `Status:` line: a step sets its own mark in its own commit; the main thread sets a phase's mark at its close and rewrites "Where the run stands" at each landing. No other list is kept. `.claude/goal-progress.json` gets a new `updated` and one `log` line when a step or a part starts, when a subagent ends and at each commit, so the band never goes an hour without a line; a builder's description starts with its step id ("4.2-ui: pane layout"), and a job in `running` names its `step`, so the band shows the step in progress before its mark lands from a worktree.
2. **Scope is the plan.** Build each step's acceptance as written, nothing more. A real gap is an open question in "Open questions" with a default; ideas go to "Later".
3. **Order.** Steps that touch different files may run side by side, up to 2, each in its own worktree and branch (for example 1.2 with 1.3, 2.1 with 2.2); steps that share a file (`hooks/register.tsx`, `src/store.ts`, `src/capture.ts`, `src/review.ts`, `src/pane.tsx`, `src/pane-actions.ts`, `README.md`) run one after another. A large step (schema, module and screen together, or sized L; here 1.4 and 7.1) is split by the main thread into two or three parts at natural seams before it starts, each with its share of the acceptance, built one after another in the same worktree. The main thread assigns unique names when a step starts. A long job (1.4's model comparison, 5.1's note review, 6.2's replay) runs as its step says: stages with the fetched raw data kept and reprocessed, never fetched again; a per-item work list so a rerun resumes and redoes only failed or outdated items; a sample batch checked first, then batches of 5 to 15 minutes in the background, each printing a line of results; retries with backoff and an error budget that stops it; its cost cap; no job runs over about 20 minutes without printed results.
4. **A step** is built by a fresh OpenRouter builder (`C:/Users/User/.claude/plugins/cache/agents-plugin/ag/1.14.0/scripts/ext-build.ps1`, model `deepseek/deepseek-v4.1-flash-1017`), except the UI part 4.2-ui at Opus high, steps 1.2, 2.2, 5.1, 5.3, 7.1 and 8.1 (the key, prompts sent out, the user's notes and settings) at Opus medium, and copy (end-user copy, such as 6.3's README and the pane's text, at Opus high; technical copy at Opus medium), from a brief of pointers in `.claude/goal-prompt/20261205-cmem/briefs/<step>.md`: this file with the step's line range and this section's range, and `path:lines` of the code it builds on (the functions it adapts, the files it names, one test of the kind it writes as the pattern). It reads by range only (Read with offset and limit, Grep with a limit; a hook refuses printing source or plan files in the shell; each worktree is made under `.claude/worktrees/<step>` and gets a copy of `.claude/settings.local.json`, which wires that hook), makes its first edit within about 20 tool calls, writes only the tests the plan names (otherwise at most one integration test per real flow and unit tests for pure logic), runs `claude plugin validate plugins/cmem` and `claude plugin test plugins/cmem` once, sets its status mark and commits.
5. **Handoff.** At about 100 tool calls a builder stops at a safe point (committed, nothing half written) and returns "HANDOFF" with a note of at most 15 lines in its report: done (commits), left, what fails (command and first error lines), files with line ranges, next action. The next builder starts from the note and the branch's log and makes its first change within about 10 tool calls. A failed step's report is the same note, and a fresh Opus high subagent continues the step (never restarted, no other step in its place). An OpenRouter HANDOFF (exit 3) goes to a fresh OpenRouter builder with the note; an OpenRouter failure (exit 1) goes to Opus high. Exit 2 (setup error) stops the run as blocked and is told to the user.
6. **Landing:** rebase on the latest main, `claude plugin validate plugins/cmem`, `claude plugin test plugins/cmem`, merge into main, `git push origin main`; nothing else, in under 10 minutes. After a fix only the failed check runs again. Never commit on main while a landing runs. Never commit `ideas/*/data/`, a key, or personal details (names, emails, project names, transcript quotes): this repo is public.
7. **Phase close:** every step of the phase marked; the whole suite once (`claude plugin test plugins/cmem`); one review of the phase's diff at Opus high (findings fixed or deferred with a reason); the phase marked `shown` (gate) or `done`; pushed; `git status` clean. Every phase here is a gate: the run sends the user a short summary of what to look at and asks with AskUserQuestion (approved; approved with notes or answers; changes; pause), waits for the answer in the run, writes it into this file (answers into the open questions, changes as `fix <n>` steps), updates later steps first if the answer changes them, marks the gate `done` and goes on. Anything the run shows the user to look at (pane screenshots, design images, the model, stats and replay reports), at a gate, after a fix, or when a UI part has built or changed the pane and the user is asked to review it, goes on one review page opened in their browser, numbered as the questions: `powershell -NoProfile -ExecutionPolicy Bypass -File $HOME/.claude/ag/review-page.ps1 -Title "<what>" "<path or URL>|<caption>" ...` (`-Spec <json>` adds what to look at in each and the questions); the chat gets the page's path and the numbered list, never only file paths or `[image]` lines. Pane screenshots are of a real terminal session, wide (about 160 columns) and narrow (about 100 columns). A step only the user can move (`waiting for you: <what>`, such as setting the key in their own terminal or Phase 7's trial week) does not stop the run: the steps that do not wait on it go on, and when nothing else can, the run asks the same way (done, go on; skip it for now; pause). A question declined or dismissed with no text is a pause: the run never asks it again, sets progress "waiting", rewrites "Where the run stands" and ends; a decline with text is the answer. The run never asks for a key in chat; if one is pasted it is not used, repeated or stored.
8. **Model and effort:** planning, design (step 4.1 first gets `/ag:design <this file> <4.1's line range>` with Gemini images, whose `design/<yyyymmdd>-cmem-pane/` folder the UI part works from), the UI part 4.2-ui and larger reviews at Opus high; building function on OpenRouter `deepseek/deepseek-v4.1-flash-1017` (1.2, 2.2, 5.1, 5.3, 7.1 and 8.1 at Opus medium); copy never on OpenRouter: end-user-facing copy at Opus high, technical copy at Opus medium; a failed step at Opus high; browser checks and mechanical work at Sonnet. Paid OpenRouter calls (1.4, 5.1, 6.2, within each step's cost cap), installing CMem locally for live replays and screenshots, and step 7.1's change to `~/.claude/settings.json` (after its restore is shown working) are allowed without asking. A builder report is at most 20 lines; longer output goes to `.claude/goal-prompt/20261205-cmem/logs/`, OpenRouter runs also to `logs/ext-runs.jsonl`.
9. **Feedback during the run.** The user's note on work in progress is first written into this plan by the main thread, in the user's words: a change to a step not yet landed goes into that step's acceptance; anything else becomes a fix step of the current phase (`fix <n>`, with its status mark). Then it is routed like any step: design or UI feedback to an Opus high UI part; function feedback to OpenRouter, except steps kept on Claude. If an OpenRouter builder of that step is still running, it finishes first. Feedback on a step an OpenRouter builder built and that has not landed resumes that builder (`-Resume <session id>` from `logs/ext-runs.jsonl`) with a brief of the feedback lines; once landed, it is a new fix step with a fresh builder. A note that changes scope or a decision is confirmed with the user before it is written.

## Open questions

Each question has an id and options or a default; the plan goes ahead with the recommended option or the default if the user says nothing.

- **Q1.** How is the repo laid out?
  - A. A marketplace at the root pointing to `plugins/cmem/`, as ag does (recommended)
  - B. The plugin at the repo root, with no marketplace
  - **Answer 2026-12-05:** A (A marketplace at the root pointing to plugins/cmem/, as ag d)
- **Q2.** Where is the OpenRouter key kept?
  - A. CMem's own OS key store, set with `cmem-key.ps1` in the user's terminal; `OPENROUTER_API_KEY` wins when set (recommended)
  - B. A sensitive `userConfig` field in the manifest, kept by Claude Code's secure storage and set on the plugin's config screen
  - C. Only the `OPENROUTER_API_KEY` environment variable
  - **Answer 2026-12-05:** A (CMem's own OS key store, set with cmem-key.ps1 in the user's)
- **Q3.** Where do project rules live?
  - A. Under `~/.claude/cmem/rules/projects/`, keyed by the repo's root path, outside every repo (recommended)
  - B. In the project's own `.claude/cmem/rules.json`, which can be committed and shared
  - **Answer 2026-12-05:** A (Under ~/.claude/cmem/rules/projects/, keyed by the repo's ro)
- **Q4.** What happens to an auto-memory note once it is accepted as a CMem rule? Default: A.
  - A. It is left untouched, and the rule records the note's path
  - B. CMem adds a line to the note saying it moved to CMem
  - C. CMem deletes the note after the user confirms
  - **Answer 2026-12-05:** C (CMem deletes the note after the user confirms)
  - **Answer 2026-12-05 (replaces C):** A, plus removal by hand later. Notes stay untouched; accepted offers become rules with `sourceRef`; step 5.3 checks clashes; step 7.1 backs the notes up for a CMem-only trial; the user removes proven notes in step 8.1. Moved to Context as Decided.
- **Q5.** What does a hard rule do at the tool call?
  - A. Refuse the call with the rule and what to do instead, and inform the user (recommended)
  - B. Ask the user to allow or refuse each time
  - **Answer 2026-12-05:** A (Refuse the call with the rule and what to do instead, and in)
- **Q6.** Should a log-only week (shadow mode) run before offers go live? Default: B.
  - A. Yes: one week in shadow mode after Phase 2, reviewed before offers turn on
  - B. No: offers go live at the Phase 2 gate; shadow mode stays as a setting
  - **Answer 2026-12-05:** B (No: offers go live at the Phase 2 gate; shadow mode stays as)
- **Q7.** Should calls ask OpenRouter for providers that keep no prompt data (`provider.data_collection: "deny"`)? Default: A.
  - A. Yes, if both models still route with it in the step 2.2 check; otherwise no, and the README says so
  - B. No
  - **Answer 2026-12-05:** A (Yes, if both models still route with it in the step 2.2 chec); no training allowed, so only providers that do not train on or keep prompts; a model that cannot route this way is not used
- **Q8.** May the research's synthetic eval set be committed as a test fixture? Default: A.
  - A. Yes, after reading it to confirm it holds no personal details
  - B. No: write a new synthetic set in the repo
  - **Answer 2026-12-05:** A (Yes, after reading it to confirm it holds no personal detail)
- **Q9.** Which models does the classifier use, primary and fallback? Asked at the Phase 1 gate, after step 1.4's report. Default: A.
  - A. The report's recommended primary and fallback (recommended)
  - B. The research's two picks, `google/gemini-3.5-flash-lite` and `qwen/qwen4-35b-a3b`, if both qualify in the report
  - C. Another pair the user names from the report
  - **Default taken overnight 2026-12-06:** A: primary `qwen/qwen4-35b-a3b`, fallback `deepseek/deepseek-v4.1-flash` (the report's recommendation; `model-report.html` in this folder). B does not hold: `google/gemini-3.5-flash-lite` missed the 1.5 s p90 bar (1509 ms). For the morning review: `upstage/solar-mini-4-5` also qualified, is the fastest and cheapest, and had the best `when` quality of the qualified models. To be confirmed or changed by the user; a change becomes a `fix <n>` step.
- **Q10.** Which privacy settings does every OpenRouter call require? OpenRouter's docs do not say that `data_collection: "deny"` alone rules out providers that keep prompts without training (Context). Default: A.
  - A. Deny data collection, so no training and no storing: `data_collection: "deny"` and `zdr: true` (recommended)
  - B. `data_collection: "deny"` only: no training, but providers may keep prompts for a time
  - C. A, and the user also turns on ZDR-only and turns off Safety Retention endpoints in the OpenRouter account's privacy settings
  - **Answer 2026-12-05:** A (Deny data collection, so no training and no storing: data_co)
- **Q11.** How long does the CMem-only trial (Phase 7) run? Default: one week, ending with the step 6.1 stats report for that week.
  - A. One week, then the stats report and Keep or Restore (recommended)
  - B. Two weeks, for more restated-rule counts
  - C. Until the user ends it, with a stats report each week
  - **Answer 2026-12-05:** A (One week, then the stats report and Keep or Restore)
- **Q12.** Does CMem-only mode turn auto memory off for every project or one? Default: A.
  - A. Every project: `autoMemoryEnabled: false` in `~/.claude/settings.json` (recommended; all notes are backed up either way)
  - B. Only the projects the user picks, in each project's `.claude/settings.local.json`
  - **Answer 2026-12-05:** A (Every project: autoMemoryEnabled: false in ~/.claude/setting)
- **Q13.** Should CMem listen to prompts in headless `claude -p` sessions? Found at the 2.4 landing: a builder's brief, sent through `claude -p` with CMem installed, was classified and became an offer. Each such prompt is a paid classifier call, and the offer is not the user's rule. Default: A.
  - A. Yes, as built: every session is heard and stray offers are dismissed in the pane (the plan as written)
  - B. No: skip prompts from non-interactive sessions, as a `fix` step (recommended)
  - **Answer 2026-12-06:** B (No: skip prompts from non-interactive sessions, as a fix ste)
- **Q14.** Should the Rules tab's Edit, Make hard or soft, and Retire log an event? The plan's event list has no type for them (found at the 4.2-fn landing). Default: A.
  - A. No event, as built: the rule file shows the change (the plan as written)
  - B. Add `rule_edited` and `rule_retired` events, as a `fix` step
  - **Answer 2026-12-06:** B (Add rule_edited and rule_retired events, as a fix step)
- **Q15.** Batch 0's bar of at most 2 reference or user rules (step 5.1) assumes those notes record facts, but on real data such notes often state instructions in their own words ("use X", "write a script first"); in batch 0, 5 of the 9 did, and 2 more were facts the classifier turned into rules. Meeting the bar would drop real rules (found at the 5.1 landing). Default: A.
  - A. Keep the offers as built: each waits for the user's Save, nothing is saved on its own, and the user dismisses the fact-derived ones in the pane (the default taken overnight)
  - B. Drop reference and user notes from the review unless their description is a direct instruction, as a `fix` step
  - **Answer 2026-12-06:** A (Keep the offers as built: each waits for the user's Save, no)
- **Q16.** Step 6.2 runs over "the 100 paraphrased messages" and "the about 7 failed-rule cases kept in `data/`", but neither set was in `data/` when the step started (found 2026-12-06). Default: A.
  - A. Build both sets locally on Claude from the user's own chats, paraphrased, in the gitignored `data/` folder (step 6.2a), then run the experiments over them (step 6.2b); third-party builders never read `data/` (the default taken overnight)
  - B. The user supplies the sets; 6.2b waits for them
  - **Answer 2026-12-06:** A (Build both sets locally on Claude from the user's own chats,); can you confirm what you want, I already reviewed 20-30 items in the CMem pane of one project
- **Q17.** In step 6.2's model check the primary, qwen/qwen4-35b-a3b, met the target (2 false offers per 100, 0 missed) but gave no valid answer for 2 of 100 messages, so `score` marks it not qualified and would pick deepseek/deepseek-v4.1-flash (3 false offers per 100, scope right 0.80, worst latency 1343 ms against 3046 ms). Default: A.
  - A. Keep qwen as primary; a message with no valid answer goes to the deepseek fallback, as it does now (recommended)
  - B. Swap them: deepseek primary, qwen fallback
  - **Answer 2026-12-06:** A (Keep qwen as primary; a message with no valid answer goes to)
- **Q18.** The pane's **Restore** runs `off` in one click, with no confirm (the Phase 7 review). Step 7.1 allows one click; **Turn on CMem-only** asks once first. Default: A.
  - A. No confirm, as step 7.1 says (recommended)
  - B. Ask once before Restore, as Turn on does (fix step)
  - **Answer 2026-12-06:** not sure what is restore
  - **Answer 2026-12-06 (after it was explained):** no Restore button or anything like it; the user runs `/cmem-only off` when they want it. Step 8.10 added.
- **Q19.** The Phase 6 reports are plain tables with a footnote per column, and the model check report's own pick (deepseek, since qwen's p90 of 1654 ms misses the 1500 ms bar) differs from the models CMem uses (qwen first, Q17 A). The user asked whether they are clear enough (morning review item 10). Default: A.
  - A. Leave them as built (recommended)
  - B. Add a two-line summary at the top of each report: what the week or run shows in words, and, in the model check, why the plugin's pick differs (fix step)
  - **Answer 2026-12-06:** A (Leave them as built)
- **Q20.** Where 8.24's tighter triggers come from. Default: A.
  - A. Worked out locally from the rule's own words, free and instant; the person can type their own (recommended)
  - B. Asked from the classifier on OpenRouter, a small paid call per rule

## Later

- Codex support.
- A model check at tool time for hard rules that local patterns cannot express.
- Rules that expire or are reviewed after a time without firing.
- Sync of user rules across machines.
- Shared team rules committed to a repo.
- Writing accepted rules back into CLAUDE.md or `.claude/rules/`.
- A public marketplace listing.
- A review lock across two Claude sessions running at once (the Phase 5 review; one session is single-flight from step 5-fix2).
- One meaning for `--reprocess` in `model-compare.ts` and `replay.ts`, and failed answers kept raw in `replay.ts` (Phase 6 review; `replay.ts` follows long-jobs.md, and `model-compare.ts` is a done step).
- A spawned real-Node test of `cmem-only.mjs` against a temp home, covering the realpath check, the real file I/O and Windows paths (Phase 7 review; the tests use the in-memory seams).
- A new CMem-only trial that is kept, so notes become proven and Phase 8's Remove can be tried on real notes (the 2026-12-05 trial ended restored; the user signed off Phases 7 and 8 without it on 2026-12-08).

## Where the run stands

Plan updated 2026-12-05 with /ag:plan: Q1–Q6 and Q8 answered; Q4 (delete after confirm) added step 5.3 and changed the review design and step 5.1's acceptance.

Plan updated 2026-12-05 with /ag:plan: Q7 decided (no training; deny, plus ZDR as new Q10 decides) and moved to Context with OpenRouter's data-policy facts and live model prices; added step 1.4 (classifier model comparison, report and pick, Q9) to Phase 1; steps 2.1, 2.2, 5.1, 6.2 and 6.3 use the picked models and the privacy settings; Q4 changed to A plus removal by hand, so step 5.3 became the clash check and removal moved from 5.3 to step 8.1 (was 6.4, new Phase 8); added step 7.1 CMem-only mode (backup, switch, restore) and the Phase 7 trial gate, with Q11 (trial length) and Q12 (every project or one); "proven" now means a passed replay and a kept trial; Context records Claude Code's `autoMemoryEnabled` switch; the Solution design follows all of these.

2026-12-05: set up to run with /ag:goal-prompt-3rdparty (function builders on OpenRouter deepseek/deepseek-v4.1-flash-1017; 1.2, 2.2, 5.1, 5.3, 7.1 and 8.1 on Opus medium).

2026-12-06: Phase 1 shown. 1.1 to 1.4 landed on main (1.4 at 22ecd96): full model run 13 models × 115 prompts, $0.158; qualified qwen4-35b-a3b, deepseek-v4.1-flash, solar-mini-4-5, gemma; gemini-3.5-flash-lite missed the p90 bar. Q9 default taken overnight (7187385): primary qwen/qwen4-35b-a3b, fallback deepseek/deepseek-v4.1-flash. Phase review (Opus high): 15 findings, all fixed (2e4aa91, plus the local pre-push hook); 30 tests pass, validate passes. For the morning review page: the model report (`~/.claude/cmem/reports/model-report-20261206.html`), the Q9 default and its alternative solar-mini-4-5 (fastest, cheapest), batch 0 cost $0.0535 over two runs. 2.1 landed (f0680f9): the pre-filter keeps 90/90 rule prompts and filters 20/25 others; 32 tests pass. 2.2 landed (f38a8f1): live check 35/35 correct on both qwen and deepseek, p90 1144 ms and 1085 ms, $0.0045 against a $0.05 cap; 39 tests pass. 2.3 landed (e6f5941): 49 tests pass. In-session check (2.2's last acceptance line), done at the 2.3 landing: a headless session's correction prompt went through the live listener to `openrouter.ai`, which the host's web-fetch policy allows; qwen answered and one `new` user-scope offer plus one `offer_shown` event were written.

2026-12-06: Phase 2 shown, default taken overnight (offers go live). 2.4 landed (2282836): basic pane with Save, Change scope and Dismiss; 50 tests pass. Phase review (Opus high): 17 findings; 16 fixed in a158f0c (restated rules now logged as `rule_repeated`, update Save retires the old rule in its own file, unknown `updates` ids become `new`, uncaught promises caught, event log and store writes serialised with temp-file rename, no prompt text in error events, key-shaped text masked in the pane and in `offers.json`, offers keep their capture-time project, session reset and key lookup at session start, stronger hook and privacy tests); 1 deferred to Phase 4, which replaces `pane-basic` (Save in-flight guard and accepted or dismissed events). 58 tests pass, validate passes. Live checks in headless sessions: a prompt with no rule gave no event and no offer; "Never use semicolons…" gave a project-scope offer about 8 s after sending, start-up and the answer included, so the ~2 s bar still needs a real interactive session. Found: headless `claude -p` sessions are heard too, so a builder's brief became an offer (Q13). For the morning review page: the gate checks in a real session (`/cmem` shows an offer within about 2 s, Save writes the right scope, the rule is still there after a restart), Q13, and three test offers in `~/.claude/cmem/offers.json` (British spelling, the builder brief, no semicolons) to Save or Dismiss.

2026-12-06: Phase 3 shown, default taken overnight (rules apply). 3.1 landed (2a2a48a): rule matching, 64 tests pass. 3.2 landed (a570347): soft rules ride with a matching prompt as one context block, with stats and a `rule_injected` event; 70 tests pass. 3.3 landed (e3f55b6): hard rules refuse the tool call with the rule and its do-instead text, a toast, `rule_denied`, and fail open with `guard_error`; 76 tests pass. 3.4 landed (b14a76d): Replace or Keep both on an update offer, Make hard with a dry match over the session's last 20 tool calls, project-scope hard rules stay in their project; 80 tests pass. Phase review (Opus high): 13 findings; 7 fixed in cfa4345 (a hard rule with no tool or pattern no longer refuses every call and is not offered Make hard, catastrophic patterns refused, invalid patterns logged as `guard_error`, the guard reads off the stats lock, word edges for `.env` and `C++`, one full stop in the deny text, `lastFired` from the engine clock); 1 not a bug (the preview clears on save); deferred with reasons: rules read on every call (one or two small file reads; a cache would still need a stat per call), stats counts can be lost when two updates race (needs an increment inside the store), `appendEvent` rewrites the whole log (Phase 2 code), slow alternation patterns not all caught, `isMeta` prompts still get rules and a stale preview after Change scope (Phase 4 replaces this pane). 86 tests pass, validate passes. Live replay in a headless session in a scratch project: the hard rule refused `npm test` before it ran, the model got "CMem rule …: Run tests on CI, not locally. Do instead: push the branch and read the CI result" and offered to push instead, one `rule_denied` event, `denied` counted; the soft rule rode only with the matching prompt and was followed. For the morning review page: the toast and the pane line in a real interactive session (a headless session draws neither), and the Make hard preview in the pane. Next: Phase 4, 4.1 pane design.

2026-12-06: 4.1 done: `design/20261206-cmem-pane/` has the design plan, 13 Gemini images (all exit 0) and `review.html`; layout B (tabs) taken as the default overnight, the pick goes on the morning page. Next: 4.2-ui (Opus high), then 4.2-fn (OpenRouter), 4.3.

2026-12-06: 4.2-ui landed (a5c045f, Opus high): `src/pane.tsx` draws layout B (status line, tabs, every state) from a `PaneModel` with one `PaneHandlers` callback per button, view state in `$.state`, cut to 24 rows; 106 tests pass. A "missed" activity line at 60 columns shortens its reason and keeps "Nothing was blocked." Next: 4.2-fn (OpenRouter) wires the data and actions and removes `pane-basic.tsx`.

2026-12-06: 4.2-fn landed (9dab678, 1df8b80): `src/pane-actions.ts` builds the pane model from the store, settings, key state and events, and wires every button (Save with an in-flight guard, Edit, Save as hard, Replace, Keep both, Keep old, Dismiss, Change scope, Make hard, the Rules tab's Edit, Make hard or soft and Retire); `pane-basic.tsx` removed; the model never holds the key. Built on OpenRouter, handed off; the main thread fixed the view state's atom reads (the engine's state scan needs literal atom names) and Replace on a clash retiring its rule. 123 tests pass, validate passes. Rule-tab changes log no event (Q14). Next: 4.3, screenshots of every pane state on one review page.

2026-12-06: Phase 4 shown, default taken overnight (layout B). 4.3 landed (5f8e32e): 16 pane states drawn by the plugin test kit at 60 columns, on one review page. Phase review (Opus high): 11 findings, none high; 9 fixed in a6debdb (one in-flight guard for every offer action, a retry-safe rule id taken from the offer, the pane redrawn when capture starts, offers and ends, the error line cleared after a later classifier success, keys masked in `addRule` and `updateRule`, Keep both on a note clash does nothing until Phase 5 and is dimmed, the view shortens "missed" lines, an empty edit says "A rule needs some text.", the edit field closes only on success). Deferred with reasons: the activity list drops "offered" lines once the offer is gone and "saved" lines for saves in other projects (needs event fields beyond the event shape in High-level design; low), and every render parses the whole `events.jsonl` while the first render can wait up to about 10 s on the key lookup (performance, for 6.1 or later; low). 135 tests pass, validate passes. For the morning review page: the layout B pick (`design/20261206-cmem-pane/review.html`), the 16 pane images, a live `/cmem` check in a real session at 110 columns or more, and Q14. Next: Phase 5, 5.1 auto-memory review job (Opus medium).

2026-12-06: 5.1 landed (6f05686, 61fd363, 7686465; Opus medium): `/cmem-review scan|fetch|classify|offers` with the raw store, manifest, cache and progress file; the note type is read from front matter nested under `metadata:` too, and restamped at classify; review prompt r3 looks at the note type first. Batch 0 (25 notes, 0 failed, $0.0024, 107 notes a minute): feedback 13 of 13 rules, all with scope and `when`; project 1 of 3; reference 5 of 7; user 2 of 2. The bar of at most 2 reference or user rules is not met: 5 of those 7 state instructions in the note's own words, so this became Q15 (default: keep the offers, the user dismisses the fact-derived ones). Full run: 106 notes, offers 88 done and 18 skipped, 0 failed, about $0.02 in all against a $0.50 cap; 88 auto-memory offers wait in the pane; the hashes of all 118 auto-memory files are unchanged and no rule was saved. 150 tests pass. For the morning review page: Q15 and the 88 pending auto-memory offers. Next: 5.2 first-run offer (OpenRouter).

2026-12-06: 5.2 landed (6c89306, c83188c; OpenRouter): at session start, when the review manifest is empty and `review/first-run.json` has no decline, a dry scan (nothing written) fills the pane's first-run card with the note and project counts. Review runs scan, fetch, classify of 25 and offers, redrawing after each, then asks again for the notes left; Not now writes `{"declined": "<time>"}`. `/cmem-review` and the card share one deps helper, and the key is looked up only for classify. The main thread declared `cmem.firstRunOffer` in the types contract (validate had failed on it). 155 tests pass, validate passes (LICENSE_MISSING and ICON_MISSING are plugin-directory notes that do not change the result, as on main). On this machine the card stays hidden, because 5.1 already filled the manifest. For the morning page: check the card on a machine or profile with no review run. Next: 5.3 note clashes (Opus medium).

2026-12-06: 5.3 landed (44b209a, 02f6e0e; Opus medium): `src/note-check.ts` marks each auto-memory rule migrated or differs against its note (a differs gets one clash offer); `/cmem-review clash` asks per project, with user-scope notes added to every project, which notes clash with an active rule or another note, caches each answer by models, prompt version `c1`, note hashes and rule texts, and makes each clash offer once with a `note_clash` event; the clash call is built in `or-request.ts` with the same privacy settings; Edit the rule, Keep both and Retire the rule on a clash offer change the store and log their event, never the note; `session.start` runs the stage in the background once the review has reached its offers. The main thread fixed a race (02f6e0e): the start-up run and `/cmem-review clash` wrote `review/clash.json` at once, so the command now waits for the start-up run. 160 tests pass, validate passes. Live: batch 0 (3 projects) gave no clash; the full stage (12 projects, about 12 calls, about $0.01) gave 6 note-against-note clash offers, 0 failed, each made once. No rule is saved yet, so no note-against-rule clash and no migrated or differs mark could be seen live. At least one offer looks like a false positive (two notes on unrelated topics). For the morning page: the 6 clash offers against their notes. Next: Phase 5 close.

2026-12-06: Phase 5 shown, default taken overnight (Q15 A: keep the offers). Phase review (Opus high): 9 findings plus the 5 known items; all fixed in 33fe43b (5-fix2, Opus medium): the start-up clash run needs a record from a run the user started and sees only classified rules; reprocessing keeps clash offers; one review lock for the pane's Review, every `/cmem-review` stage, the start-up runs and the progress writes ("A review is already running."); a changed note goes back through every stage; the first-run card is set from the notes left after a restart; batch 0 picks round-robin by project; the start-up dry scan runs in the background without project lookups; clash prompt `c2` (same situation, opposite instructions, if unsure no clash); a clash between two notes draws no rule buttons; the clash record is written before its offer, notes over the cap are skipped as too long, and a test shows the $0.50 cap stopping a run. Deferred: a review lock across two Claude sessions at once (Later). 171 tests pass, validate passes, the key scan finds nothing. Step 6.2 was split into 6.2a (the two sets, written locally on Claude, Q16) and 6.2b (replay.ts, OpenRouter); 6.2a is done (7 replay cases, 100 messages, local only). For the morning page: Q15, the 88 auto-memory offers, the first-run card on a fresh profile, the 6 clash offers (now rerun with `c2` only when the user runs `/cmem-review clash`), and Q16. Next: 6.1 stats (OpenRouter) and 6.2b (OpenRouter, building).

2026-12-06: 6.2b landed (2ddc2f9, OpenRouter): `scripts/replay.ts` (cases, `--migrated` with raw answers and `proof.json`), with false offers per 100, missed rules and worst latency in `model-compare.ts`; 174 tests pass. 6.2 done: model check over the 100 messages (qwen 2 false offers per 100, 0 missed, 98 valid; deepseek 3, 0, 100 valid; $0.0145), replay 7 of 7 passed, migrated 0 rules (none saved from notes yet; on an empty run it exits 1). Reports are local in `data/`. Q17 added (default A: keep qwen). For the morning page: the model check and replay reports, Q16 and Q17. Building: 6.1 (OpenRouter), 6.3 README (Opus high).

2026-12-06: Phase 6 shown, default taken overnight (the measures as built; Q17 A: keep qwen). 6.1 landed (2d3cfbb, OpenRouter): `/cmem-stats` writes and opens a weekly HTML report from `events.jsonl`; 6.3 landed (ab17298, Opus high): the README. Phase review (Opus high): 8 findings; 7 fixed in e4b9033 (README: shadow mode makes no offers and only logs them; the data table lists `replay/raw/` and `proof.json`) and b8a79bf (OpenRouter: replay builds a tool call only for a hard rule with a tool condition, as the guard refuses, and a prompt for every other rule; `proof.json` keeps each checked rule's pass or fail and drops rules no longer in the store; `--migrated` with no rules prints "0 migrated rules" and exits 0; stats count accepted, dismissed and not-a-rule only for offers the pane showed, so note and clash offers no longer count; the model bars live once in `model-score.ts`). Deferred: the two meanings of `--reprocess` (Later). 182 tests pass, validate passes, the key scan finds nothing. For the morning page: the stats report (`~/.claude/cmem/reports/stats-20261206.html`), the model check and replay reports in `data/`, Q16 and Q17. Next: 7.1 CMem-only mode (Opus medium, 7.1a building).

2026-12-06: 7.1 landed (814e6d3 the script, backup and restore; 689b439 `/cmem-only`, the pane's CMem-only line and the README; 201fa8e and 8198f27 README lines mended; Opus medium). 196 tests pass, validate passes, the key scan finds nothing. Real-machine round trip by the main thread: `on` backed up 118 files from 12 projects, printed "all 118 hashes equal" and set `autoMemoryEnabled` to false (it was absent); a new headless session had no auto memory section; `off` put every file back ("all 118 hashes equal"), removed the key, and left `settings.json` byte for byte as before (same hash, same 16 keys); a new headless session had auto memory again; `status` says off. CMem-only is OFF: starting the trial is the user's. For the morning page: `/memory` and the pane's status line in a real interactive session, the three CMem-only pane states, and the README section. Next: Phase 7 review, then the gate question.

2026-12-06: Phase 7 shown. Phase review (Opus high): 3 medium, 7 low findings; 9 fixed in eb8d214 (7-fix, Opus high): `off` twice says already off, state written through a temp file and before the settings switch, the old value taken from the newest manifest, `CLAUDE_CONFIG_DIR` then the home folder, the script's start check by realpath, strict restore timestamps and manifest paths kept under `projects/*/memory/`, a partial restore keeps the state on with `restore-failed` and shows it on the pane's status line, one local-calendar trial day in the script and the pane with "Trial ended on <date>: keep or restore" after day 7, quoted restore paths. Deferred: a confirm on the pane's Restore (Q18) and a spawned real-Node test (Later). 204 tests pass, validate passes, the key scan finds nothing. CMem-only is OFF. Next: the Phase 7 gate, asked of the user; Phase 8 follows the answer.

2026-12-06: Phase 7 gate answered "I'll start the trial": the user runs `/cmem-only on` themselves, so the one-week trial is theirs (waiting for you: the trial and its keep or restore); Phase 7 stays `shown` until then. Morning review page: items 1-4, 7-9, 11 and 12 ok; item 10 asked whether the Phase 6 reports are clear enough (now Q19, default A); items 5, 6, 13, 14 and questions Q9 and Q13-Q18 got no answer, so their defaults stand. Next: 8.1 (Opus medium); its gate needs a kept trial and one proven note.

2026-12-06: 8.1 landed (44086cd code, Opus medium; 0b92b1f README section, Opus high): `src/note-remove.ts` marks a migrated note proven only when its replay passed in `proof.json`, the trial was kept, its rule logged no `rule_repeated` during the trial and it is not in clash; the Rules tab shows `fired N · trial M` and the buttons **Remove note** (a note not proven asks again: **Remove anyway** or **Cancel**), **Remove all proven (N)** and **Restore**. Before removing, the note's hash must equal the review's raw copy, or the pane shows the new text and removes nothing; the note and its index line (with its line ending and position) are copied to `~/.claude/cmem/removed/<project folder>/` first, and a failed copy deletes nothing. A note in clash keeps its migrated or differs state (a new "clash" state broke an existing test) and is still never proven. 219 tests pass, validate passes, the key scan finds nothing. Next: Phase 8 review (Opus high), then the gate, which needs the user's kept trial.

2026-12-06: the user's first live test found three issues (step 8.2). Save failed with "CMem could not do that": the mod runtime has no `process` object, so CMem took the platform to be Linux and renamed files with `mv`, which only worked where Git's tools were on the PATH. 8-fix (6e15e56, 8418b63) now reads the platform from the mod environment (`$.env`: `OS`, the home folder) and renames with PowerShell's Move-Item on Windows through an encoded command. It also brings back the path checks, keeps removed records, deletes before the index and keeps the trial's end. Checked in a real Claude session with Git's tools off the PATH: a throwaway mod using CMem's file layer printed `platform win32`, renamed a file with quotes and `$()` in its name, overwrote an existing file and removed it. 8.2a (74783e2): the prompt with no offer had timed out, so the classifier timeout is now 8 s and runs off the prompt's path. 8.2b-ui (8d19cd8, Opus high) puts blank lines between the pane's sections; the header wraps at 60 columns and fits on one line at 110; the list has one line, "Up next: N offers · M from memory notes", then rows cut with "…" and the scope and source tags on the right. 234 tests pass, validate passes, the key scan finds nothing. A real Save click in the pane is the user's to try in a new session. The 60 and 110 column screenshots are on a review page; Q: hide the offer buttons in shadow mode. Next: Phase 8 review (Opus high), then the gate.

2026-12-06: Phase 8 shown. Phase review (Opus high): no high findings, 2 medium, 7 low. All 9 were fixed in 66828db (8-fix2, Opus high):
- A note is re-hashed just before it is deleted. If it changed, nothing is deleted and the pane shows the new text.
- `MEMORY.md` is re-read just before it is written.
- The note actions run one at a time.
- Backup names carry a hash of the full path, and a record counts only for its own path.
- Retire is refused while the rule's note is removed, so Restore stays reachable.
- If the delete throws, the record is dropped only when the note is still there.
- The delete command has a 15 s time limit.
- On Windows the stats report opens with Start-Process.
- The `OS` variable is read on its own, so a failure there no longer makes CMem take Windows for Linux.

The whole suite passes (239 tests), validate passes and the key scan finds nothing. Next: the Phase 8 gate, which is the user's: Save in a real session, then Remove and Restore on one proven note. A proven note needs the user's kept CMem-only trial, so Phase 7 and Phase 8 both wait on that week.

2026-12-06: Phase 8 gate answered "Pause until trial ends". Phases 7 and 8 stay `shown`. After the week, the user keeps or restores the trial, then tries Save, Remove and Restore. To resume, paste the same goal again. The pane layout review page (items 1-15, Q14 shadow buttons) is still open for answers.
2026-12-06: 8.3 done (8-fix3). The user asked for CMem to fully work and be tested for real, not in shadow mode. A test in real headless Claude sessions (temp home and store, the plugin loaded with `--plugin-dir`, the real classifier) found that a hard rule saved from a live offer refused every Bash call, because the classifier gave `tools: ["Bash"]` with a blank pattern. Fixed: a blank pattern is no pattern, a Bash draft gets a pattern from its words, Make hard needs a pattern or a non-core tool, classifier prompt v3 asks for a narrow pattern, and a draft with a pattern and words is never `always`. Rerun in real sessions: `rm -rf build` refused (`rule_denied`, folder kept) and `ls build` allowed; `git push --force` refused and `--force-with-lease` pushed; a soft commit rule injected and followed. 244 tests pass, validate passes. Left as is: a draft with no pattern and `always: true` stays always (turning it off could lose a real every-request rule; the cost is only context). The run stays paused for the trial.

2026-12-06: added steps 8.4 and 8.5. About half of the 61 pending offers were not real rules: some were about the user's own tooling, some were one-run orders, some were duplicates, and two contradicted the global CLAUDE.md. 8.4 changes the review (prompt r4, a check against the instructions, duplicates merged) and reruns it over the raw notes. 8.5 changes live capture: a rule about a tool points at the tool, and a clash with CLAUDE.md gets a warning. Both are built on Claude at Opus medium, because they touch personal data. Until 8.4 is re-run, dismiss the two "every project" offers about review pages with `-NoOpen` and about phone-size screenshots. The run stays paused for the trial.

Plan updated 2026-12-06 with /ag:plan: answers recorded. Q13 B added step 8.6 (headless sessions not heard); Q14 B added step 8.7 (`rule_edited` and `rule_retired` events); Q15, Q16, Q17 and Q19 kept their defaults; Q18 stays open (the user asked what Restore does; default A). 8.6 and 8.7 run after 8.4 and 8.5, because they share `capture.ts` and `pane-actions.ts`. All four are built on Opus medium.

2026-12-06: 8.4 to 8.7 landed (c1070c9, 1741547, b5a02b3, 29a49e8; Opus medium). Review r4 sorts notes into rule, tool or once and checks each against the CLAUDE.md files that apply (covered or contradicts); duplicates across projects become one user-scope offer; a re-run replaces only pending note offers. Live capture shows a tool notice, warns on a clash with CLAUDE.md, and does not listen in headless sessions unless `CMEM_HEAR_HEADLESS=1`; edits and retirements log `rule_edited` and `rule_retired`. Review (Opus high): 3 medium, 5 low findings; 5 fixed in 8ddbaab (Opus high): Save as hard and saving an edit also ask "Save anyway" on a clash; `@imports` are followed only to `.md` files of at most 100 KB inside the home or project folder, with keys masked; the README says the CLAUDE.md text goes to the classifier; a repeated saved rule is counted before the sorting; imports missing at the first read are watched, names compared without case on Windows. Deferred: a merged duplicate's user scope is not narrowed back when one source note drops out on a later re-run (low); the start-up clash review still calls OpenRouter in headless sessions (low; it needs a record from a review the user started, and answers are cached); UNC import paths are skipped (low). 274 tests pass, validate passes, the key scan finds nothing. Next: the 8.4 re-run over the raw notes (backup of `offers.json` first, $0.50 cap). The run stays paused for the trial.

2026-12-06: the 8.4 re-run, 8.8 and 8.9. The re-run over the raw notes showed the review model answered `about: rule` for every note (step 8.8 added). 8.8: prompt `r5` (7880526, Opus high) asks `about` first and lists the user's own tools, found without naming any plugin; its 3 runs offered 5, 4 and 3 of the 17 tool or once notes and lost no real rule; worked examples (`r6`) offered 6 to 11, so `r5` stays; about $0.38 of the $0.60 cap spent. 8.8 waits on the user to accept a median of 4 against the target of 3. 8.9 (32427b7, Opus medium): a freshly asked clash group removes its pending rule and note clash offers that the new answer did not make again, with their records; saved, dismissed, `differs` and cache-answered offers are left alone. Live `clash --reprocess` on the real store: 12 calls, about $0.006; clash offers 46 to 11, records 55 to 23; the 32 new-note offers untouched. That live run found a regression from 330f829: `/cmem-review` waited on the start-up job, a plain promise that counts against the hook's 10 s budget, so the command was skipped. Fixed in 387f631: a headless session starts no start-up job, and the command no longer waits (typed during the start-up job, it answers busy). Validate passes and the key scan finds nothing; the full suite was not run locally under the user's rule that full suites run on the CI runner (open: does CMem's 3 s suite count). Waiting for the user: accept `r5`, Q18, and the rule questions. The run stays paused for the trial.

2026-12-06: the user's answers. CMem's suite runs locally, not on the CI runner; that rule is for full projects. The CI rule's file names and "reference designs first" for all UI projects need no change. Q18: no Restore button. 8.10 (Opus high, main thread) removed the pane's CMem-only Restore button and its handler. The trial lines and the README now point to `/cmem-only off`, and the per-note Restore stays. 281 tests pass locally and validate passes. The user accepted `r5`, so 8.8 is done. Nothing waits on the user now except the trial. The run stays paused until it ends.

Plan updated 2026-12-06: step 8.14 added (Activity shows what triggered a row and OpenRouter's error message; Edit after a clash choice), from the user's answers to questions 4, 7, 8 and 9 of the v0.2.0 review.

2026-12-06: 8.14 landed (adb43a1 fn, Opus medium; 5afa648 ui, Opus high): the clash result with Edit, Heard in, Tool and Command, Matched, and OpenRouter's own error message; 314 tests pass, validate passes. Not pushed yet. Step 8.15 added from the user's look at the offer's Edit: the text showed twice, and they want to ask Claude in words to change a rule.

2026-12-06: 8.15 built (d0a7a50 fn, ed316ec ui) and 8.15-fix (8d01e0d, Opus high) after the user found the edit block too condensed: 333 tests pass, validate passes. Not pushed. Next: the user's review of the new layout, then push, 8.13 and the v0.2.1 release only on their approval. The run stays paused for the trial.

2026-12-06: the user approved the new layout, picked Opus for Ask Claude (was Sonnet in 8.15's acceptance; effort low, 30 s and 400 tokens stay), and approved the push and the v0.2.1 release now, before 8.13. Released v0.2.1 with 8.14, 8.15 and 8.15-fix; the README shows the edit block and the new merge view. 333 tests pass, validate passes. Next: 8.13, in the next release. The run stays paused for the trial.

2026-12-06: step 8.16 added from the user's look at the clash offers (repeats, cut-off texts, no suggested fix). 8.16a done (main thread): differs offers count only the text, scope and hard mark, and pending repeats are removed. Next: 8.16-fn (Opus medium), then 8.16-ui (Opus high). The edit-block fix (8.15-fix2) waits on the user's screenshot. The run stays paused for the trial.

2026-12-06: 8.16-fn and 8.16-ui done: the clash view with whole texts, marked quotes, "Why:", Claude's suggested rule and Accept suggestion, plus the edit-block and wrap fixes; 350 tests pass, validate passes. Not pushed. Steps 8.17 (Activity names the chat, the rule and why) and 8.18 (the live classifier tells a bug report from a rule; waits for the user's ok) added from the user's trial. Next: 8.17-fn (Opus medium), then 8.17-ui (Opus high).

## Feedback

- 2026-12-05 · PLAN changes: we should test classifier models and decide which one is best and estimate cost — done 2026-12-05: added step 1.4 (13 models under the privacy settings, cost per 1000 calls, monthly and one-time, HTML report) and Q9 for the pick; steps 2.1, 2.2, 5.1, 6.2 and 6.3 use the picked models
- 2026-12-06 · P8: notes about how the user's own plugin's goal runs should work were offered as rules of the project where they were written; they belong in that plugin, not in a project — done 2026-12-06: step 8.4 (review prompt r4 drops tool notes, one-run orders and notes the user's CLAUDE.md already covers or contradicts; duplicates across projects become one user-scope offer; re-run over the raw notes)
- 2026-12-06 · P8: two every-project offers contradict the global CLAUDE.md; when the user states a rule for their own plugin or commands, recommend changing the plugin instead of adding a contradicting rule — done 2026-12-06: step 8.4 (review drops covered and contradicting notes), step 8.5 (live capture: tool notice and a CLAUDE.md clash warning)
- 2026-12-05 · PLAN: "ok going to sleep, please continue until you finish complete project, make sure no secrets are pushed to remote, copy secret for openrouter from ag for testing purposes" — done 2026-12-05: (1) gates of Phases 1 to 6 do not wait overnight: each is built and checked, marked `shown`, takes its default (Q9: the report's top-ranked model under the cost and privacy rules, fallback the next from another vendor) and goes on; every gate's items go on one morning review page, and any change the user asks for then becomes a `fix <n>` step; (2) the Phase 7 gate stays the user's: CMem-only mode is never switched on for them, so the run stops there and asks; Phase 8 follows the answer; (3) a local pre-push hook scans every push for key shapes, and no key file is ever staged; (4) ag's stored OpenRouter key file is copied, unread and unprinted, into CMem's own key store (`~/.claude/cmem/secrets/openrouter.key`) for the tests and the paid runs, within each step's cost cap
- 2026-12-06 · 8.2b-ui pane review page: items 6, 7, 8 and 10 ok — done 2026-12-06: nothing to change
- 2026-12-06 · 8.2b-ui item 12: "what is make hard?" — no change 2026-12-06: answered in chat. **Make hard** saves the offer as a hard rule (Phase 3): before a matching tool call CMem refuses the call, tells Claude what to do instead and tells the user; a plain rule is only added to the prompt as a reminder. The button keeps its label.
- 2026-12-06 · 8.2b-ui Q14 (hide the offer buttons in shadow mode): "but I want saving to work!!!" — no change 2026-12-06: the buttons stay as they are. Q14 was only about shadow mode, the listen-only test mode in which nothing is saved by design. Shadow mode is off for the user (no CMem settings file, default off), so Save works as normal. Checked 2026-12-06: `claude plugin update cmem@cmem` says CMem is read from `plugins/cmem` in this repo, so main's Save fix (8-fix) is what runs. Sessions opened before the fix still run the old code until they restart or run `/reload-plugins`. A failed event-log write at 09:22 (+04:00), after the fix landed, came from such a session.
- 2026-12-06 · P8: "no I don't want shadow mode, I want it to fully work and test" — done 2026-12-06: step 8.3 (fixes from a test in real headless sessions: capture, Save, Make hard, the guard refusing and allowing, injection)
- 2026-12-06 · v0.2.0 review, questions 4, 7, 8 and 9: edit after a clash choice; see what triggered an Activity row and the details of the prompt; see the actual error — done 2026-12-06: step 8.14
- 2026-12-06 · 8.14: the offer's Edit is unclear (the text shows twice); the user wants to ask Claude to change or simplify a rule while editing — done 2026-12-06: step 8.15
- 2026-12-06 · 8.15 review, items 1 and 2: "can we make it more clear and leave more space for entering what we want etc. like multi line or similar"; "it's all too condensed again" — done 2026-12-06: 8.15-fix
- 2026-12-06 · 8.15 second review: layout ok; Ask Claude's model: Opus; push: yes; release v0.2.1: yes — done 2026-12-06: `IMPROVE_MODEL` set to `opus` and its test; v0.2.1 released (8.13 goes in the next release)

2026-12-06: 8.17-ui done (main thread, Opus high): the Activity tab has a "Show: This chat · All chats" switch, a dim chat tag on rows from other chats (it shortens first, so a missed row keeps "Nothing was blocked."), a `Chat:` line in the details after the time, and details that wrap whole instead of being cut; 361 tests pass, validate passes. 8.17 done. Next: merge 8.18 (d159644 on `step-8.18`), then the user reloads the plugin.

2026-12-06: 8.18 merged into main (27c8d22): the live classifier gets the user's own tools and the repo's name and no longer offers a bug report or feature request as a rule (sample of 20: 0 of 10 bug reports offered, 10 of 10 rules kept, about $0.005). 363 tests pass, validate passes. Not pushed. Next: the user reloads the plugin and goes on with the trial; 8.13 is for later.

2026-12-06: 8.19 merged into main: the pane keeps what it read and re-reads a file only when its size or time changed or CMem wrote it; the note check runs once per session and after a rule or review answer changes. A redraw with nothing changed went from 270 file calls to 3 in the 50-note-rule test. Session start also removes old offers and rules temp files. 368 tests pass, validate passes. Not pushed. Next: the user reloads the plugin.

2026-12-06: 8.20 merged into main (2e0f43e): renames go through a cmd move on Windows (about 20 ms instead of 270–430 ms through PowerShell), and the pane's top line shows Saving…, Dismissing…, Retiring…, Restoring… or Removing… while an action runs. 373 tests pass, validate passes. Not pushed. Next: 8.21, clearer Activity details.

2026-12-07: 8.21 merged into main (13f9caf): an added event keeps a masked 100-character prompt excerpt; Activity details have a dim label column (12 columns wide, not 10, so "Do instead" and "Told Claude" fit; the plan's `Told` label is "Told Claude") and one block per rule; an opened row stays in the list when its details are long. Shots are mockups drawn from the test kit, on a review page. 378 tests pass, validate passes. Not pushed. Next: the user reloads the plugin and looks at the review page.

2026-12-08: fix merged into main: after checking a prompt, capture cleared its status line entry with an empty string, which left a bare "cmem:" in every chat; it now clears with undefined. 378 tests pass, validate passes. Not pushed.

2026-12-08: the user approved the 8.17, 8.18 and 8.21 review pages with no renames; main pushed to GitHub up to a990d24 after a clean key scan; no release yet.

2026-12-08: Plan updated with /ag:plan: 8.22 (no rules added to automatic messages), 8.23 (each rule added once per context) and 8.24 (review common trigger words on the Rules tab, 8.24-fn and 8.24-ui), from the token check; Q20 added, default A. Next: build 8.22, 8.23, then 8.24.

2026-12-08: 8.22 and 8.23 landed on main (ed17758): automatic messages get no rules, and each rule is added once per context, again after /clear or a main compaction; 384 tests pass.

2026-12-08: 8.24 landed on main (1d85efa, 9424ff9): the Rules tab shows how many rules listen for common words, and Review goes through them one at a time (use a suggestion, edit the words, keep, next); 400 tests pass. Its pictures are mockups from the test kit, not real terminal shots, and are on a review page for the user. Not pushed or released.

2026-12-08: 8.13 landed on main (e8ead7c, Opus medium): a live offer whose rule Claude wrote into a CLAUDE.md or memory file in the same turn shows "Covered by CLAUDE.md" or "Covered by a memory note", with Save in CMem too and Dismiss; word overlap first, one classifier call only when unclear; 408 tests pass. The user signed off Phases 1 to 8 (done 2026-12-08), Phases 7 and 8 without a kept trial (a new trial is in Later), and approved the push and the v0.3.0 release, made the same day with 8.13 to 8.24. Every step is done. Open: the user's answers to the 8.24 review page.
