# CMem

A Claude Code plugin (hooks plus a mod pane) for rule memory. It is a separate plugin and repo from the `ag` plugin (the AgentsPlugin repo), and must not depend on ag being installed.

## Where things are

- `ideas/ideas.json` and `ideas/ideas.html`: the idea list, managed by ag's `ideas.mjs`. The idea is **CMEM-IDEA-001** (it was AGPL-IDEA-001 in the AgentsPlugin repo).
- `ideas/CMEM-IDEA-001-memory-that-listens-and-applies-rules/research.json` and its rendered `research.html`: the research, with verdict go-with-changes at medium confidence. The user decided **go**.
- `ideas/*/data/` holds raw research data, including notes drawn from the user's own chat history. It is gitignored. Never commit it, because this repo is public.
- The `where` paths in the research's "current" section (`plugins/ag/...`, `rules/...`) point to the AgentsPlugin repo, a sibling folder at `../AgentsPlugin`.

## Decided so far

- The offers to save or change a rule appear in the plugin's own pane.
- Success means the user no longer has to repeat rules, and Claude clearly follows them better.
- A hard rule may refuse a tool call, tell the model what to do instead, and inform the user.
- Existing auto-memory notes are reviewed at the start.
- The research's pick for the "is this a rule" classifier on OpenRouter is Gemini 3.5 Flash-Lite, with Qwen4 35B-A3B as fallback. It uses a short timeout and fails open.

## Next step

Run `/ag:plan CMEM-IDEA-001`. Once a plan exists, run `ideas.mjs status CMEM-IDEA-001 planned`.

## Rules

- This repo is public. Put no personal details in any committed file: no names, emails, project names or transcript quotes.
