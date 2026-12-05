# CMem

A memory plugin for Claude Code that listens, saves rules to the right scope, and applies them at the moment they matter.

- It watches each prompt for rules and preferences, including ones said as corrections ("again…", "stop…"), not only "remember this".
- It proposes whether a rule belongs to this project or to all projects, and asks once before saving a new rule or changing an existing one.
- When a rule applies, for example before a test or deploy command, it adds that rule to the model's context. A hard rule may refuse the tool call, tell the model what to do instead, and tell you.
- At the start it reviews the memory notes you already have.

**Status:** researched, decided go. Not built yet. The research is in [`ideas/`](ideas/): open `ideas/ideas.html`, then the idea's `research.html`.
