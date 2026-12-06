# CMem

CMem is a Claude Code plugin that remembers your rules.

When you correct Claude, or say "always" or "never", CMem offers to save what you said as a rule. You see the offer in CMem's own pane. A rule you save is given to Claude again on later requests where it applies, so you do not have to repeat it. A hard rule goes further: it refuses a tool call that breaks it and tells Claude what to do instead.

CMem can also read your existing Claude Code auto-memory notes and offer rules from them.

CMem uses a small model on OpenRouter to decide whether a prompt states a rule. For that you need your own OpenRouter API key.

## Install

In Claude Code, add the marketplace and install the plugin:

```
/plugin marketplace add alexgvozden/CMem
/plugin install cmem@cmem
```

Start a new session. Then check that CMem loaded:

```
/cmem-status
```

It prints `CMem loaded.`, the folder where your rules are kept, and whether your key is set.

## Set your OpenRouter key

Set the key in your own terminal. Never paste it into the chat with Claude.

The key script is in the installed plugin, in a folder named after the plugin's version (`0.1.0` below). If your version differs, change that part of the path.

Windows (PowerShell):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "$HOME\.claude\plugins\cache\cmem\cmem\0.1.0\scripts\cmem-key.ps1" set
```

macOS and Linux (PowerShell 7, `pwsh`):

```sh
pwsh -File ~/.claude/plugins/cache/cmem/cmem/0.1.0/scripts/cmem-key.ps1 set
```

The script asks for the key and hides what you type. The script has two more verbs:

- `check` prints `set` or `not set`.
- `where` prints where the key is kept.

Where the key is kept:

- **Windows:** in `~/.claude/cmem/secrets/openrouter.key`, encrypted for your Windows user only.
- **macOS:** in the Keychain, under the service `cmem-openrouter`.
- **Linux:** in the system keyring through `secret-tool`, under the service `cmem-openrouter`. Without `secret-tool`, it goes in `~/.claude/cmem/secrets/openrouter.key`, readable only by you but not encrypted. The script warns you when this happens.

If the environment variable `OPENROUTER_API_KEY` is set, CMem uses it instead.

CMem looks up the key when a session starts. After you set it, start a new session and run `/cmem-status`. It should say `key set`.

Without a key, CMem does not listen for new rules. Rules you have already saved still apply.

## Commands

| Command | What it does |
| --- | --- |
| `/cmem` | Opens the CMem pane. |
| `/cmem-status` | Shows whether CMem loaded, where your rules are kept, and whether your key is set. |
| `/cmem-review <stage>` | Reviews your auto-memory notes in stages. See [Your auto-memory notes](#your-auto-memory-notes). |
| `/cmem-stats` | Writes a weekly report and opens it in your browser. |
| `/cmem-only on \| off \| keep \| status \| restore <timestamp>` | Turns CMem-only mode on or off. See [CMem-only mode](#cmem-only-mode). |

### `/cmem-stats`

The report is one HTML file, saved as `~/.claude/cmem/reports/stats-<date>.html`. For each week it shows:

- offers shown, saved and dismissed;
- false offers a day;
- rules you had to say again;
- rules given to Claude, and tool calls refused;
- classifier timeouts and errors.

## Soft and hard rules

Each rule has a text, a scope and a `when`.

- **Scope.** A user rule applies in every project. A project rule applies only in the project where you saved it.
- **`when`** says when the rule applies. It can list words, tools, a pattern, or say the rule always applies.
- **`instead`** is optional. It tells Claude what to do instead.

### Soft rules

A soft rule is a reminder. When your prompt contains one of the rule's words, or the rule always applies, CMem adds it to the request under the heading "CMem rules for this request". At most 8 rules go in at a time. A rule with an `instead` reads like this:

```
- <rule text> Do instead: <instead>
```

### Hard rules

A hard rule refuses a tool call. It matches on the tool name and the call's command or file path. When a call matches, CMem refuses it and tells Claude:

```
CMem rule <id>: <rule text>. Do instead: <instead>
```

You also see a short notice, and the refusal is listed in the pane.

A rule can be made hard only when it names a tool or a pattern. Before you save a hard rule, CMem shows how many of your recent tool calls it would have refused. If CMem cannot check a call, it lets the call through.

## The pane

Open the pane with `/cmem`. The top line shows whether your key is set, the classifier, shadow mode, and how far a note review has got.

The pane has three tabs.

### Offers

Each offer shows the rule text, its scope, and when it applies. You can:

- **Save** it as a rule;
- **Edit** the text first;
- **change** the scope between user and project;
- **Make hard**, when the rule names a tool or a pattern;
- **Dismiss** it. CMem asks why: "Not a rule" or "Not now".

Some offers are about a rule you already have:

- **An update.** Your prompt changes a saved rule. The offer shows the old and new text. You can choose **Replace**, **Keep both** or **Keep old**.
- **A clash.** A new rule disagrees with a rule you have. The offer shows both.

If you only repeat a rule you already saved, CMem makes no offer. It counts the repeat for `/cmem-stats`.

### Rules

All your saved rules, grouped as "Yours" (user rules) and "This project". Type in the filter box to find one. For a rule you pick, you can **Edit** it, **Make hard** or **Make soft**, or **Retire** it. A retired rule no longer applies.

### Activity

A list of what CMem did: rules given to Claude, tool calls refused, and classifier timeouts or errors.

## Your auto-memory notes

Claude Code keeps auto-memory notes in `~/.claude/projects/<project>/memory/`. CMem can read them and offer rules from them.

**CMem never changes or deletes a note on its own.** Every change it makes on its own is to its own rules. It removes a note only when you press **Remove note** or **Remove all proven**, and it keeps a copy first. See [Remove a note CMem has proved](#remove-a-note-cmem-has-proved).

### The first review

When a session starts and you have notes not yet reviewed, the pane asks whether to review them and shows how many there are. Choose **Review** or **Not now**. After **Not now**, it stops asking. Each note goes to OpenRouter and comes back as an offer in the pane. A progress line shows the review as it runs.

### `/cmem-review` stages

You can also run the review yourself, one stage at a time:

```
/cmem-review scan
/cmem-review fetch
/cmem-review classify
/cmem-review offers
/cmem-review clash
```

- `scan` finds your notes.
- `fetch` keeps a local copy of each one.
- `classify` sends each note to OpenRouter to find the rules in it. It needs your key.
- `offers` turns the results into offers in the pane.
- `clash` looks for notes that disagree with a rule or with another note. It needs your key.

Useful flags:

- `--limit N` handles only the first N notes.
- `--only-failed` retries only the notes that failed.
- `--reprocess` runs a stage again on notes it has already done.
- `--dry-run` shows what would happen and sends nothing.

The other flags are `--batch-size N`, `--concurrency N`, `--ids a,b` and `--since YYYY-MM-DD`.

To pick up where a review stopped, run the same stage again. Each review run stops when it reaches $0.50 of model cost.

### Clash offers

A clash offer shows a note and a rule that disagree, with the note's path. You can:

- **Edit the rule**;
- **Keep both**;
- **Retire the rule**.

When two notes disagree and no rule is involved, the only choice is **Keep both**. You can then edit the notes yourself.

Once you have run `/cmem-review clash`, CMem runs the clash check again at the start of a session when a note or a rule has changed.

### Remove a note CMem has proved

Once a note is a rule, you may not need the note any more. On the Rules tab, a rule made from a note shows the note's state in brackets, such as `[migrated]` or `[proven]`. It also shows `fired N · trial M`: how often the rule fired in all, and how often during the CMem-only trial.

A note is proven when all of these hold:

- the note still matches its rule, and is in no clash;
- its rule passed the replay check (`proof.json`);
- the [CMem-only trial](#the-one-week-trial) ended with **Keep**;
- you did not have to say the rule again during the trial.

A note in a clash is never proven. If a trial ended with **Restore**, no note is proven until a later trial is kept.

To remove a note, pick its rule and press **Remove note**. If the note is not proven, CMem asks again and says so. Choose **Remove anyway** or **Cancel**. **Remove all proven (N)** removes every proven note and skips the rest. A note that differs from its rule, or is in a clash, cannot be removed.

Before it removes a note, CMem checks that the note still matches the copy it reviewed. If the note has changed, the pane shows its new text and removes nothing. Press **Close** to clear the message.

Remove deletes the note file and its line in that project's `MEMORY.md`. Every other line stays as it was. Before it deletes anything, CMem copies both to `~/.claude/cmem/removed/<project folder>/`:

- `<note file>`: the note as it was;
- `<note file>.json`: the index line, its position, the note's hash and the date.

If the copy fails, nothing is deleted.

A removed note's rule shows `note removed` and a **Restore** button. Restore puts the file back, and the line back in its place in `MEMORY.md`. If the index has changed since, the line goes at the end. The copy then leaves `removed/`. If another file now sits at the note's path, nothing is restored.

The CMem-only backup is a second copy. If you turned CMem-only on, `~/.claude/cmem/backup/<timestamp>/` still holds every note and `MEMORY.md` as they were then.

## CMem-only mode

In CMem-only mode, CMem's rules take the place of Claude's auto memory. While it is on, Claude writes no new auto-memory notes. Your old notes stay where they are, and a copy is kept.

CMem never turns this on by itself. Only you do, with `/cmem-only on` or **Turn on CMem-only** on the pane's Rules tab. The pane first shows how many notes and projects it will back up, and where. The change applies to new sessions.

### The one-week trial

The pane's status line shows `CMem-only: on since <date>, day N of 7`. On day 7 it says the trial ends today. To decide:

1. Run `/cmem-stats` and look at the report.
2. Run `/cmem-only keep` to keep it on, or `/cmem-only off` to go back to auto memory. The pane's **Keep** button does the same as `keep`; the pane has no button for `off`.

`/cmem-only status` shows where things stand.

### The backup and how to restore

Before it switches anything, CMem copies your auto-memory notes and your settings to `~/.claude/cmem/backup/<timestamp>/` and checks each copy. If a copy does not match, nothing is switched, and the pane names the file and the reason.

To turn auto memory back on:

- `/cmem-only off`;
- or, in a terminal, `node ~/.claude/cmem/backup/<timestamp>/restore.mjs off`. This works even when CMem is uninstalled.

## Turn the classifier off, or try shadow mode

Both settings live in `~/.claude/cmem/settings.json`.

To stop sending anything to OpenRouter:

```json
{ "classifier": "off" }
```

CMem then makes no new offers. Your saved rules still apply.

To see what CMem would offer, without keeping anything:

```json
{ "shadow": true }
```

In shadow mode the classifier still runs, but CMem makes no new offers. It only notes in the event log that it would have made one, with its kind and no text. Offers already waiting in the pane can only be dismissed.

By default the classifier is on and shadow mode is off.

Headless sessions (`claude -p`, SDK runs) are not listened to, though your rules still apply there; set `CMEM_HEAR_HEADLESS=1` in the session's environment to listen to them too.

## What is sent to OpenRouter

CMem sends text to OpenRouter only in these cases:

- **When you type a prompt.** Slash commands are skipped. A prompt is sent only when it looks like a correction or a rule, checked on your computer first. CMem sends the prompt (up to 2,000 characters) and your saved rules that apply here (their id, scope and text), so the model can tell an update or a clash from a new rule. If no answer comes within 8 seconds, CMem does nothing; this check runs after your prompt is sent, so it never slows you down.
- **When you review notes.** Each note is sent with your saved rules that apply to it.
- **When you run the clash check.** Your saved rules and notes are sent, each cut to 1,200 characters.

Each classified prompt and each note review also sends the CLAUDE.md files that apply. These are your global `~/.claude/CLAUDE.md` and the project's own `CLAUDE.md`, each with the `.md` files it imports. Only imports inside your home folder or the project folder are read, each at most 100 KB. The text is cut to 40,000 characters, and keys in it are masked. It lets the classifier tell when a rule is already covered by these files, or goes against them.

Every call asks OpenRouter for `data_collection: "deny"` and `zdr: true`. That means only providers that do not store or train on your data may handle it.

Text that looks like an OpenRouter key is masked in errors, the event log and the pane.

### Set the same in your OpenRouter account

The request settings do not cover everything. Set these too:

1. Open [openrouter.ai/settings/privacy](https://openrouter.ai/settings/privacy).
2. Turn off training on your data, so no provider that trains is used.
3. Turn off Safety Retention endpoints, or turn on ZDR-only. With `zdr: true`, OpenRouter still uses Safety Retention endpoints if your account allows them.

More detail: [Zero Data Retention](https://openrouter.ai/docs/guides/features/zdr) and [Provider selection](https://openrouter.ai/docs/guides/routing/provider-selection).

## Models

CMem uses `qwen/qwen4-35b-a3b`, and falls back to `deepseek/deepseek-v4.1-flash`. The list is in `plugins/cmem/config/models.json`.

These two were picked by comparing 13 models on a set of test prompts. See the [model report](plans/20261205-rule-memory-plugin/model-report.html) (download it and open it in a browser).

### Run the comparison yourself

From a clone of this repo, with Node 22.6 or later and your key set:

```sh
node --experimental-strip-types plugins/cmem/scripts/model-compare.ts fetch --models all
node --experimental-strip-types plugins/cmem/scripts/model-compare.ts score
node --experimental-strip-types plugins/cmem/scripts/model-compare.ts report
```

The report is written to `~/.claude/cmem/reports/model-report-<date>.html`. A run stops when it reaches $1 of model cost; change that with `--cap`. Use `--models picked` to test only the two picked models, and `--dry-run` to see what would be sent.

## Where your data lives

Everything CMem keeps is in `~/.claude/cmem/`:

| Path | What it holds |
| --- | --- |
| `rules/user.json` | Your user rules. |
| `rules/projects/` | One file of rules for each project. |
| `offers.json` | Offers waiting in the pane. |
| `events.jsonl` | The log of what CMem did. |
| `settings.json` | Your settings, when you make one. |
| `review/` | The note review's local copies and results. |
| `reports/` | The stats and model reports. |
| `model-compare/` | Raw results of model comparisons. |
| `replay/raw/` | The model's saved answers from the replay check of migrated rules, one file per rule. |
| `proof.json` | Which migrated rules passed the replay check. |
| `removed/` | Copies of the notes you removed and their index lines, one folder per project. A copy leaves when you restore its note. |
| `secrets/` | The key file, on Windows and on Linux without `secret-tool`. |
