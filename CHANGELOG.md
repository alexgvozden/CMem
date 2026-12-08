# Changelog

All notable changes to CMem are listed here, newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.3.0] - 2026-12-08

### Added

- When Claude has already written a rule you said into a CLAUDE.md file or a memory note in the same turn, its offer says "Covered by CLAUDE.md" or "Covered by a memory note", with **Save in CMem too** and **Dismiss**.
- A clash offer shows the whole note and the whole rule, with the clashing words of each marked and a "Why:" line. Claude (Opus) suggests a rule that settles the clash, and **Accept suggestion** saves it in one press; **Edit** opens it in Merge first.
- Every event now records which chat and project folder it came from; each Activity row names its chat ("this chat", the folder and the chat's start time, or "earlier chat"), and Activity can show This chat or All chats.
- An "added" row shows why the rules came in (`2 rules · matched: push, deploy`, or `every prompt`); its details list each rule with the word that brought it in.
- The pane's top line shows Saving…, Dismissing…, Retiring…, Restoring… or Removing… while a button's action runs.
- Activity details have a label column (When with the time and chat, Trigger, Prompt, Command, Matched, CMem did, Told Claude) and one block per rule: the rule in bold, Do instead, dim facts and what it listens for.
- An "added" event keeps the first 100 characters of the prompt, masked, in the local log, so its details can show which prompt brought the rules in. Older events show no Prompt line.
- The Rules tab can review rules that listen for common words and tighten their triggers, one rule at a time: use a suggestion, edit the words, or keep them. Nothing changes without your OK.

### Changed

- Rules are no longer added to automatic messages, such as task notifications and command output; only to what you type.
- A rule is added once per context, and again after the conversation is compacted or cleared.

### Fixed

- The status line no longer keeps an empty "cmem:" entry in every chat after CMem checks a prompt.
- An opened Activity row stays in the list when its long details leave little room.
- Saving, dismissing and retiring are much quicker on Windows: a file is renamed with a cmd move instead of starting PowerShell for each write.
- A rule's "When:" line lists both its prompt words and its tools, and says "Every prompt" for a rule that always applies.
- Activity details wrap onto more rows instead of being cut, so a rule's whole text is shown.
- Leftover temporary event files older than a minute are removed when a session starts.
- The edit block keeps its buttons in view, and long rules wrap onto the right number of rows.
- Asking Claude for a clash suggestion no longer stops early; if it fails, the pane says why.
- A rule saved from a memory note no longer gets a clash offer when only punctuation, letter case, its trigger words or its "instead" differ from the note's draft. Such offers already waiting are removed.
- CMem no longer offers to save a bug report or a feature request as a rule.
- The pane draws fast: a redraw reads only the files that changed and checks the memory notes once per session, not on every draw. Leftover temporary offer and rule files older than a minute are removed when a session starts.

## [0.2.1] - 2026-12-06

### Added

- Activity details show what triggered a row (the prompt an offer was heard in, the refused tool and command, the words that matched) and OpenRouter's own error message.
- After a note-clash choice (Both apply, Use the note, Merge, Keep the rule) the pane shows the resulting rule with Edit and Done.
- While editing a rule (an offer's Edit, the Rules tab's Edit, a clash result's Edit, or Merge) you can ask Claude to change it, for example "make it shorter". Claude (Opus, through your own Claude Code session) puts its version into the field, and nothing is saved until you press Save.

### Changed

- While editing, the rule's text shows once, in a field at least three rows tall (up to five for a long rule), under "Edit the rule, then Save:". "Ask Claude to change it:" has its own line and a three-row field that keeps what was asked. Blank lines separate the parts, and the buttons are only Save and Cancel edit (Cancel merge when merging); the others come back after. While a clash result's rule is being edited, the offers are hidden until Save or Cancel edit.

## [0.2.0] - 2026-12-06

The first tagged release.

### Added

- Hears your rules: when you correct Claude, or say "always" or "never", a small model on OpenRouter decides whether you stated a rule, and CMem offers to save it in its own pane. The check runs after your prompt is sent, waits at most 15 seconds and fails open.
- Soft rules are added to later requests where they apply. Blocking rules refuse a tool call that breaks them and tell Claude what to do instead.
- **Block if broken** on an offer shows how many of your recent tool calls the rule would have blocked, before anything is saved; **Save as blocking** then saves it.
- Update offers for a rule you already have: **Use new**, **Keep both** or **Keep old**, with a line saying what each one does.
- Clash offers when a memory note and a rule disagree, with four choices: **Both apply**, **Use the note**, **Merge** or **Keep the rule**. Each leaves the note linked to a CMem rule, so you can remove the note later.
- Activity details: pick a row on the Activity tab to see the full time, the whole rule with its scope and when it applies, the note an offer came from, or the reason for an error.
- Review of your existing auto-memory notes, at the first start or in stages with `/cmem-review` (`scan`, `fetch`, `classify`, `offers`, `clash`), with `--limit`, `--only-failed`, `--reprocess` and `--dry-run`. Notes about a tool, one-off notes and notes already covered by CLAUDE.md are sorted out.
- Remove a note CMem has proved, with a copy kept first, and Restore to put it back.
- CMem-only mode (`/cmem-only on | off | keep | status | restore <timestamp>`): backs up your notes and settings, turns off auto memory, and runs a one-week trial.
- `/cmem-stats`: a weekly HTML report of offers, false offers, repeated rules, refused calls and classifier errors.
- `/cmem-status`, shadow mode, and a setting to turn the classifier off.
- The OpenRouter key is set in your own terminal with `cmem-key.ps1` and kept in the system's key store. Every call asks for no data collection and zero data retention.
- **Try again** on a classifier error reruns the check on the prompt it missed. The prompt is held in memory only, never written.
- The classifier error in the pane's header can be clicked: it opens the Activity tab on that error, with what happened, the cause in plain words and what to do.
- The status line reads "CMem: checking for a rule…" while the classifier is asked, and a toast says when CMem heard a rule or could not check a prompt.

### Changed

- "Make hard" is now **Block if broken**, "Save as hard" is **Save as blocking**, and "Make soft" is **Stop blocking**. Rules that block are tagged `● blocks`.
- On an update offer, **Replace** is now **Use new**.
- The classifier no longer holds up your prompt. When the first model has not answered after 4 seconds, CMem also asks the second one and takes the first good answer; it waits at most 15 seconds. Providers are picked by speed among those that meet the privacy settings.
- Clash offers come from the latest clash run only.

### Removed

- The pane's Restore button for CMem-only mode. Use `/cmem-only off` instead.

### Fixed

- `/cmem-review` no longer waits on the start-up job, which could run past the hook's 10-second limit.
- Headless sessions (`claude -p`, SDK runs) are no longer listened to, unless `CMEM_HEAR_HEADLESS=1` is set.

## [0.1.0]

Development version on `main`, never tagged.

[Unreleased]: https://github.com/alexgvozden/CMem/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/alexgvozden/CMem/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/alexgvozden/CMem/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/alexgvozden/CMem/releases/tag/v0.2.0
