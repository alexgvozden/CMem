# Design plan: CMem pane

The CMem pane is a terminal pane beside the chat in Claude Code. `/cmem` opens it, and so does the toast's hint when a new offer arrives. The engine draws it with its own elements (`Box`, `Text`, `Button`), in the terminal's colours, so the mockups use a dark terminal and monospace text. That is a reading of "light theme unless the input says otherwise": this pane has no theme of its own. The pane must fit 24 rows. Long lists end in "and N more", and a pane opened unasked seats from 110 columns, so the mockups draw it about 60 columns wide beside the chat.

## Layout options (the user picks one)

All three share the status line on row 1 and the same copy. They differ in how the four sections share 24 rows.

- **A. Stacked.** Offers, Rules and Activity are drawn one under another, each with a heading and a count, cut to a few rows each. Everything is visible at once, but each section gets about 5 rows, so an offer with its old rule beside it pushes the rest out.
- **B. Tabs (recommended).** Row 2 is a tab row: `Offers 2 · Rules 10 · Activity`. The pane opens on Offers when an offer is waiting, otherwise on Rules. Offers show one at a time as a card (`1 of 2`, `‹ ›`), so an update or clash has room for the old rule beside the new one. Rules have a filter field with typeahead and one action row for the selected rule, not buttons on every row. Each section gets about 20 rows.
- **C. Offer focus.** One offer card fills the pane. Rules and Activity shrink to one summary line each at the bottom (`Rules: 6 yours, 4 this project · open`), opening as a full view on Enter. Fastest for answering offers; rules take one more step.

**Default taken overnight: B.** It fits 24 rows without cutting an offer in half, keeps every section one key away, and follows the user's way of working: a filter field with typeahead instead of a long list, and one action row for the selected item instead of buttons on every row.

## Pages

- **CMem pane** (one pane, four sections). Used by the person working in Claude Code, to answer offers to save a rule, look at and change their rules, and see what CMem did.
  - Status line: key set or not (never the value), classifier on, off or listening, shadow mode, review progress.
  - Offers: rules CMem heard in prompts, waiting for Save or Dismiss.
  - Rules: saved rules, yours (all projects) and this project's.
  - Activity: what CMem did lately, including misses.

## States

All states are drawn in layout B; the layout images show the full state in A, B and C.

- **Full, new offer** (`pane-layout-b`): status line, tabs with Offers selected, offer 1 of 2: the rule text in quotes, scope, when in words, Save, Edit, Make hard, Dismiss. The user saves, edits the text, changes scope, previews Make hard, or dismisses (then picks Not a rule or Not now).
- **Classifying (loading)**: the status line shows `listening…` in place of `classifier on` while a call is out. Nothing else changes and nothing waits on it. Shown in `pane-layout-b`.
- **Update offer** (`pane-offers-update`): Old and New side by side (one above the other), with Replace, Keep both, Keep old.
- **Clash, note and rule** (`pane-offers-clash-note`): an auto-memory note and a rule disagree. The note's file and its text, the rule and its hard mark, with Edit the rule, Keep both, Retire the rule.
- **Rules** (`pane-rules`): filter field; groups "Yours" and "This project · my-app" with counts; each row: hard mark, text cut to one line, how often it fired; the selected row's actions on one line at the bottom: Edit, Make soft (or Make hard), Retire. Long groups end in "and N more".
- **Rules from auto-memory notes** (`pane-rules-auto-memory`): rows that came from a note carry its state: migrated, differs, clash, proven; a removed note shows `note removed 20 Dec` and Restore; the group's footer has "Remove all proven".
- **Activity** (`pane-activity`): newest first, time, a verb and the rule text: refused, added, offered, saved, missed. A miss is shown plainly, with "nothing was blocked".
- **Empty** (`pane-empty`): no rules and no offers, one line on how rules get caught.
- **No key** (`pane-no-key`): status line `key not set`; a short block saying capture is off, the command to run in the user's own terminal, and that saved rules still apply.
- **Offline or error** (`pane-error`): status line `classifier error`; the last error in words with its time, "nothing was blocked", saved rules still apply.
- **First-run review** (`pane-first-run`): an offer card "Review 37 auto-memory notes" with what is sent where and that nothing is changed; Review and Not now; then a progress line per batch.
- **Shadow** (`pane-shadow`): status line `shadow mode`; offers titled "Would have offered", with the buttons drawn dim and only Dismiss live.

## Components

- **Status line** (every state): `CMem · key set · classifier on · 6 yours · 4 this project`. Words, not icons. Shadow and review progress join it when they apply.
- **Tab row** (layout B): three tabs with counts; the selected one is bold with the accent colour.
- **Offer card** (Offers, first run, shadow): a heading (`Offer 1 of 2`, `Update`, `Clash`), the text in quotes, one line each for Scope and When, and a row of bracketed buttons, the first one in the accent colour.
- **Side by side** (update and clash): two labelled lines, `Old` and `New` (or `Note` and `Rule`), each with its source in dim text.
- **Filter field** (Rules): `Filter: ▏` with a dim hint `type to filter`.
- **Rule row** (Rules): `● hard` or `○` (soft), the text, `fired 12`, and a note state tag when it came from a note.
- **Action row** (Rules): the selected rule's actions, once, at the bottom.
- **Notice block** (no key, error, empty): two to four lines in dim text, the first line plain.

## Copy

Status line:

- `CMem · key set · classifier on · 6 yours · 4 this project`
- `CMem · key set · listening… · 6 yours · 4 this project`
- `CMem · key not set · capture off · 6 yours · 4 this project`
- `CMem · key set · classifier error · 6 yours · 4 this project`
- `CMem · key set · shadow mode · 6 yours · 4 this project`

Tabs: `Offers 2` · `Rules 10` · `Activity`

New offer:

- `Offer 1 of 2` `‹ ›`
- `"Use pnpm, not npm, in this repo"`
- `Scope: this project (my-app) · change`
- `When: Bash commands that mention npm`
- Buttons: `Save` `Edit` `Make hard` `Dismiss`
- After Dismiss: `Why dismiss?` `Not a rule` `Not now`

Make hard preview (from 3.4): `This rule would refuse 1 of the last 14 tool calls.` then the call cut to one line, then `Save as hard`.

Update offer:

- `Update to a rule you have`
- `Old: Write commit messages in the past tense` (dim: `yours · fired 31`)
- `New: Write commit messages in the imperative: "Add", not "Added"` (dim: `heard just now`)
- Buttons: `Replace` `Keep both` `Keep old`

Clash between a note and a rule:

- `Clash: a memory note and a rule disagree`
- `Note: Run the tests locally before every push` (dim: `my-app · memory/testing.md`)
- `Rule: Run tests on CI, not locally` (dim: `hard · this project · fired 4`)
- Buttons: `Edit the rule` `Keep both` `Retire the rule`

Rules:

- `Filter: ▏` (dim: `type to filter`)
- `Yours (6)` and `This project · my-app (4)`
- Rows: `● hard  Run tests on CI, not locally   fired 4`, `○  Write commit messages in the past tense   fired 31`, `○  Answer in British English   fired 9`, `and 3 more`
- Action row: `Selected: Edit · Make soft · Retire`

Rules from notes (tags after the text): `migrated`, `differs`, `clash`, `proven`, and `note removed 20 Dec · Restore`; footer `Remove all proven (2)`.

Activity:

- `21:22  refused  Run tests on CI, not locally`
- `21:22  added    2 rules to your prompt`
- `21:20  offered  Use pnpm, not npm, in this repo`
- `21:18  saved    Answer in British English`
- `21:05  missed   The classifier timed out after 1.5 s. Nothing was blocked.`

Empty:

- `No rules yet.`
- `When you correct Claude, or say "always" or "never", CMem offers to save it here.`

No key:

- `Capture is off: no OpenRouter key.`
- `Run this in your own terminal, not in the chat:`
- `pwsh -File <plugin>/scripts/cmem-key.ps1 set`
- `Your saved rules still apply.`

Offline or error:

- `The classifier could not be reached at 21:05: openrouter.ai did not answer.`
- `Nothing was blocked. Your saved rules still apply.`
- `CMem tries again with your next prompt.`

First-run review:

- `Review 37 memory notes from 5 projects?`
- `Each note goes to OpenRouter (no training, no retention) and comes back here as an offer. No note is changed or deleted.`
- Buttons: `Review` `Not now`
- Progress: `Review: batch 2 of 4 · 18 of 37 notes · 11 offers`

Shadow:

- `Shadow mode: CMem lists what it would have offered. Nothing can be saved.`
- `Would have offered` with the offer text; buttons dim; `Dismiss` live.

## Image prompts

Each prompt is in `prompts/<name>.txt`. All share one style paragraph, quoted once here:

> UI mockup, screenshot style, of a terminal side pane in a dark terminal coding app. The pane is about 60 monospace columns wide and 24 rows tall, with a thin box-drawing border and the title "CMem" in the top border. Near-black background (#121212), light grey text (#D0D0D0), dim grey secondary text (#7A7A7A), one amber accent (#E0A030) for the selected tab and the first button. Buttons are bracketed text like [ Save ]. To the left of the pane, a faded strip of a chat transcript shows that the pane sits beside the chat. Flat and crisp, no device frame, no icons or emoji, 16:10 image. Every word must be legible and spelled exactly as given.

### pane-layout-a

> Layout A, stacked sections. Row 1, the status line in dim text: "CMem · key set · classifier on · 6 yours · 4 this project". Then three sections one under another, each with a heading and a count in bold: "Offers (2)" with one short offer, "Use pnpm, not npm, in this repo" and "[ Save ] [ Edit ] [ Make hard ] [ Dismiss ]" on one line; "Rules (10)" with three rows ("● hard  Run tests on CI, not locally   fired 4", "○  Write commit messages in the past tense   fired 31", "○  Answer in British English   fired 9") and "and 7 more"; "Activity" with two lines ("21:22  refused  Run tests on CI, not locally", "21:20  offered  Use pnpm, not npm, in this repo"). Sections are separated by a thin dim rule. Everything is visible at once and tight.

### pane-layout-b-offers-new

> Layout B, tabs (the recommended layout), new offer. Row 1, the status line in dim text: "CMem · key set · classifier on · 6 yours · 4 this project". Row 2, a tab row: "Offers 2" (bold, amber, underlined) · "Rules 10" · "Activity". An offer card: heading "Offer 1 of 2" with "‹ ›" at the right; the rule in quotes on its own line, "Use pnpm, not npm, in this repo"; then "Scope: this project (my-app) · change" and "When: Bash commands that mention npm" in dim text; then a button row "[ Save ]" (amber) "[ Edit ]" "[ Make hard ]" "[ Dismiss ]". Below the card, in dim text: "Offer 2 of 2: Answer in British English". Generous empty rows under it; the pane is calm and uncluttered.

### pane-layout-c

> Layout C, offer focus. Row 1, the status line in dim text: "CMem · key set · classifier on · 6 yours · 4 this project". One large offer card fills most of the pane: "Offer 1 of 2" heading, the rule "Use pnpm, not npm, in this repo" in larger emphasis, "Scope: this project (my-app) · change", "When: Bash commands that mention npm", and the button row "[ Save ]" (amber) "[ Edit ]" "[ Make hard ]" "[ Dismiss ]". At the bottom, two one-line summaries in dim text with a thin rule above them: "Rules: 6 yours, 4 this project · open" and "Activity: refused 1 call today · open".

### pane-offers-update

> Layout B, an update offer. Row 1, the status line in dim text: "CMem · key set · classifier on · 6 yours · 4 this project". Row 2, a tab row: "Offers 2" (bold, amber, underlined) · "Rules 10" · "Activity". A card with heading "Update to a rule you have". Two labelled lines one above the other: "Old: Write commit messages in the past tense" with "yours · fired 31" in dim text beneath it, and "New: Write commit messages in the imperative: \"Add\", not \"Added\"" with "heard just now" in dim text beneath it; the New line is brighter. Button row: "[ Replace ]" (amber) "[ Keep both ]" "[ Keep old ]".

### pane-offers-clash-note

> Layout B, a clash between an auto-memory note and a rule. Row 1, the status line in dim text: "CMem · key set · classifier on · 6 yours · 4 this project". Row 2, a tab row: "Offers 2" (bold, amber, underlined) · "Rules 10" · "Activity". A card with heading "Clash: a memory note and a rule disagree" with a small amber bar at the left edge of the card. Two labelled lines: "Note: Run the tests locally before every push" with "my-app · memory/testing.md" in dim text beneath, and "Rule: Run tests on CI, not locally" with "hard · this project · fired 4" in dim text beneath. Button row: "[ Edit the rule ]" (amber) "[ Keep both ]" "[ Retire the rule ]".

### pane-rules

> Layout B, the Rules tab. Row 1, the status line in dim text: "CMem · key set · classifier on · 6 yours · 4 this project". Row 2, a tab row: "Offers 2" · "Rules 10" (bold, amber, underlined) · "Activity". A filter field "Filter: ▏" with a dim hint "type to filter". Group heading "Yours (6)" with rows: "○  Write commit messages in the past tense   fired 31", "○  Answer in British English   fired 9" (this row selected, drawn with an inverted amber background), "○  Keep replies short   fired 6", and "and 3 more" in dim text. Group heading "This project · my-app (4)" with rows: "● hard  Run tests on CI, not locally   fired 4", "○  Use pnpm, not npm   fired 12", "and 2 more". At the bottom, one action row for the selected rule: "Selected: [ Edit ] [ Make hard ] [ Retire ]".

### pane-rules-auto-memory

> Layout B, the Rules tab showing rules that came from auto-memory notes. Row 1, the status line in dim text: "CMem · key set · classifier on · 6 yours · 4 this project". Row 2, a tab row: "Offers 2" · "Rules 10" (bold, amber, underlined) · "Activity". A group heading "From memory notes (5)". Rows, each ending with a small tag in dim text in brackets: "○  Use pnpm, not npm   [migrated]", "○  Write tests before the fix   [differs]", "● hard  Run tests on CI, not locally   [clash]" (the tag in amber), "○  Answer in British English   [proven]", "○  Keep replies short   [proven]", and one dim row "Prefer small commits   note removed 20 Dec · [ Restore ]". Under the group, a footer button "[ Remove all proven (2) ]".

### pane-activity

> Layout B, the Activity tab. Row 1, the status line in dim text: "CMem · key set · classifier on · 6 yours · 4 this project". Row 2, a tab row: "Offers 2" · "Rules 10" · "Activity" (bold, amber, underlined). A list, newest first, in three aligned columns (time, verb, text): "21:22  refused  Run tests on CI, not locally", "21:22  added    2 rules to your prompt", "21:20  offered  Use pnpm, not npm, in this repo", "21:18  saved    Answer in British English", "21:05  missed   The classifier timed out after 1.5 s. Nothing was blocked." The verb "refused" is amber; the "missed" line is dim but plain, not red.

### pane-empty

> Layout B, the empty state. Row 1, the status line in dim text: "CMem · key set · classifier on · 0 yours · 0 this project". Row 2, a tab row: "Offers 0" · "Rules 0" (bold, amber, underlined) · "Activity". In the middle of the pane, a short notice: "No rules yet." in plain text, and under it in dim text: "When you correct Claude, or say \"always\" or \"never\", CMem offers to save it here." Lots of empty space; calm.

### pane-no-key

> Layout B, no key set. Row 1, the status line in dim text: "CMem · key not set · capture off · 6 yours · 4 this project", with "key not set" in amber. Row 2, a tab row: "Offers 2" · "Rules 10" (bold, amber, underlined) · "Activity". At the top of the body, a notice block with an amber bar at its left edge: "Capture is off: no OpenRouter key." in plain text, then in dim text "Run this in your own terminal, not in the chat:", then a command line in a slightly lighter box "pwsh -File <plugin>/scripts/cmem-key.ps1 set", then "Your saved rules still apply." Below the notice, the rules list starts: "Yours (6)" with two rows and "and 4 more".

### pane-error

> Layout B, the classifier could not be reached. Row 1, the status line in dim text: "CMem · key set · classifier error · 6 yours · 4 this project", with "classifier error" in amber (not red). Row 2, a tab row: "Offers 2" · "Rules 10" · "Activity" (bold, amber, underlined). At the top of the body, a notice block: "The classifier could not be reached at 21:05: openrouter.ai did not answer." in plain text, then in dim text "Nothing was blocked. Your saved rules still apply." and "CMem tries again with your next prompt." Below, the activity list: "21:22  refused  Run tests on CI, not locally", "21:05  missed   openrouter.ai did not answer".

### pane-first-run

> Layout B, the first-run review of auto-memory notes. Row 1, the status line in dim text: "CMem · key set · classifier on · 6 yours · 4 this project". Row 2, a tab row: "Offers 2" (bold, amber, underlined) · "Rules 10" · "Activity". A card with heading "Review 37 memory notes from 5 projects?". Under it, two lines in dim text: "Each note goes to OpenRouter (no training, no retention) and comes back here as an offer." and "No note is changed or deleted." Button row: "[ Review ]" (amber) "[ Not now ]". Below the card, separated by a thin dim rule, the progress of a review already running, as an example: "Review: batch 2 of 4 · 18 of 37 notes · 11 offers" with a thin amber progress bar about half full.

### pane-shadow

> Layout B, shadow mode. Row 1, the status line in dim text: "CMem · key set · shadow mode · 6 yours · 4 this project", with "shadow mode" in amber. Row 2, a tab row: "Offers 2" (bold, amber, underlined) · "Rules 10" · "Activity". A one-line banner in dim text: "Shadow mode: CMem lists what it would have offered. Nothing can be saved." Then a card with heading "Would have offered", the rule in quotes "Use pnpm, not npm, in this repo", "Scope: this project (my-app)", and a button row where "[ Save ]" "[ Edit ]" "[ Make hard ]" are drawn very dim (disabled) and only "[ Dismiss ]" is normal.

## Image commands

Run from the project root, one after another, on Gemini (the default provider):

- `powershell -NoProfile -ExecutionPolicy Bypass -File C:/Users/User/.claude/plugins/cache/agents-plugin/ag/1.14.0/scripts/design-image.ps1 -PromptFile design/20261206-cmem-pane/prompts/pane-layout-a.txt -Out design/20261206-cmem-pane/images/pane-layout-a` → exit 0
- `powershell -NoProfile -ExecutionPolicy Bypass -File C:/Users/User/.claude/plugins/cache/agents-plugin/ag/1.14.0/scripts/design-image.ps1 -PromptFile design/20261206-cmem-pane/prompts/pane-layout-b-offers-new.txt -Out design/20261206-cmem-pane/images/pane-layout-b-offers-new` → exit 0
- `powershell -NoProfile -ExecutionPolicy Bypass -File C:/Users/User/.claude/plugins/cache/agents-plugin/ag/1.14.0/scripts/design-image.ps1 -PromptFile design/20261206-cmem-pane/prompts/pane-layout-c.txt -Out design/20261206-cmem-pane/images/pane-layout-c` → exit 0
- `powershell -NoProfile -ExecutionPolicy Bypass -File C:/Users/User/.claude/plugins/cache/agents-plugin/ag/1.14.0/scripts/design-image.ps1 -PromptFile design/20261206-cmem-pane/prompts/pane-offers-update.txt -Out design/20261206-cmem-pane/images/pane-offers-update` → exit 0
- `powershell -NoProfile -ExecutionPolicy Bypass -File C:/Users/User/.claude/plugins/cache/agents-plugin/ag/1.14.0/scripts/design-image.ps1 -PromptFile design/20261206-cmem-pane/prompts/pane-offers-clash-note.txt -Out design/20261206-cmem-pane/images/pane-offers-clash-note` → exit 0
- `powershell -NoProfile -ExecutionPolicy Bypass -File C:/Users/User/.claude/plugins/cache/agents-plugin/ag/1.14.0/scripts/design-image.ps1 -PromptFile design/20261206-cmem-pane/prompts/pane-rules.txt -Out design/20261206-cmem-pane/images/pane-rules` → exit 0
- `powershell -NoProfile -ExecutionPolicy Bypass -File C:/Users/User/.claude/plugins/cache/agents-plugin/ag/1.14.0/scripts/design-image.ps1 -PromptFile design/20261206-cmem-pane/prompts/pane-rules-auto-memory.txt -Out design/20261206-cmem-pane/images/pane-rules-auto-memory` → exit 0
- `powershell -NoProfile -ExecutionPolicy Bypass -File C:/Users/User/.claude/plugins/cache/agents-plugin/ag/1.14.0/scripts/design-image.ps1 -PromptFile design/20261206-cmem-pane/prompts/pane-activity.txt -Out design/20261206-cmem-pane/images/pane-activity` → exit 0
- `powershell -NoProfile -ExecutionPolicy Bypass -File C:/Users/User/.claude/plugins/cache/agents-plugin/ag/1.14.0/scripts/design-image.ps1 -PromptFile design/20261206-cmem-pane/prompts/pane-empty.txt -Out design/20261206-cmem-pane/images/pane-empty` → exit 0
- `powershell -NoProfile -ExecutionPolicy Bypass -File C:/Users/User/.claude/plugins/cache/agents-plugin/ag/1.14.0/scripts/design-image.ps1 -PromptFile design/20261206-cmem-pane/prompts/pane-no-key.txt -Out design/20261206-cmem-pane/images/pane-no-key` → exit 0
- `powershell -NoProfile -ExecutionPolicy Bypass -File C:/Users/User/.claude/plugins/cache/agents-plugin/ag/1.14.0/scripts/design-image.ps1 -PromptFile design/20261206-cmem-pane/prompts/pane-error.txt -Out design/20261206-cmem-pane/images/pane-error` → exit 0
- `powershell -NoProfile -ExecutionPolicy Bypass -File C:/Users/User/.claude/plugins/cache/agents-plugin/ag/1.14.0/scripts/design-image.ps1 -PromptFile design/20261206-cmem-pane/prompts/pane-first-run.txt -Out design/20261206-cmem-pane/images/pane-first-run` → exit 0
- `powershell -NoProfile -ExecutionPolicy Bypass -File C:/Users/User/.claude/plugins/cache/agents-plugin/ag/1.14.0/scripts/design-image.ps1 -PromptFile design/20261206-cmem-pane/prompts/pane-shadow.txt -Out design/20261206-cmem-pane/images/pane-shadow` → exit 0
