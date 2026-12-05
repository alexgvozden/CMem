# Brief: CMem pane

Input, exactly as given:

> plans/20261205-rule-memory-plugin/plan.md 503-509 (step 4.1 CMem pane; screens in the plan's "Screens (UX and UI)" section). Overnight goal run: the user is asleep, so do not ask; take the recommended layout as the default and put the pick on the morning review page.

Options: provider gemini (the default; the goal asked for Gemini images), count 1, no dry-run.

From `plans/20261205-rule-memory-plugin/plan.md`, lines 503-509 (step 4.1):

> ### 4.1 Pane design
>
> - Files: `design/<yyyymmdd>-cmem-pane/`
> - Design: Screens (UX and UI)
> - Acceptance: `/ag:design` (a development tool only, not a dependency of CMem) produces a design plan and images for these states: offers (new, update and clash, including a clash between a note and a rule), rules, rules from auto-memory notes (migrated, differs, clash, proven, removed with Restore), activity, empty, no key, offline or error, first-run review and shadow. Its `review.html` is opened for the user, and the user picks a layout.
> - Size: S
> - Status: todo

The screens it builds on are in the same plan, "Screens (UX and UI)" (lines 245-264): four sections (Offers, Rules, Activity, Status line), a CMem-only line from step 7.1, and the states Empty, No key, Classifying, Offline or error, First run, Shadow, CMem-only on and CMem-only failed. The CMem-only states belong to step 7.1 and are not drawn here.
