# Working on takusu

## Current product direction

Takusu is a planner with explicitly started voice conversations. The current
plan is [doc/plan/button-voice-agent.md](doc/plan/button-voice-agent.md).

- Keep normal user-configured task reminders, conversation sessions and approval.
- Do not add resident evaluation, activity inference, wake-word listening,
  proactive speech, evaluator heartbeats, leases or resident-device election.
- Delete obsolete code, APIs, types, settings and tests together. Do not retain
  compatibility shims solely for retired resident-agent clients.
- Preserve task, schedule and work-history data unless the user requests otherwise.
  Retired resident-only metadata can be discarded by migrations.
- Historical plans describe history, not implementation requirements. Prefer
  the current code and product plan over stale phase numbers or WI labels.

## Work safely

- Inspect the existing changes before editing; do not overwrite unrelated work.
- Use Jujutsu (`jj`) for version-control mutations. Read-only Git commands are OK.
- Do not push or create/update a PR unless asked, or given an issue to close.
- For an explicitly supplied issue, first run `./scripts/issue-assign.sh <N>`.
  If it reports `already-assigned`, stop and report the ownership conflict.
  Issue work includes creating a PR with `Closes #N` unless told otherwise.
- Before a push, fetch and rebase the working change onto the actual PR target;
  never rewrite `main` or another target branch. See
  [.devin/rules/pr-workflow.md](.devin/rules/pr-workflow.md).
- Finish code work with `jj describe -m "<description>"`: present tense,
  lowercase first word, no trailing period.

## Verification

Use Nix for native dependencies: `nix develop .#rust --command <command>`.
Run checks appropriate to the changes, and report failures rather than hiding them.

- Rust: `cargo check --workspace`, `cargo nextest run --workspace`,
  `cargo clippy --workspace --all-targets --all-features`, and formatting.
- Worker storage changes also require a `wasm32-unknown-unknown` check; a host
  workspace check does not compile the D1 implementation.
- Mobile: lint, `tsc --noEmit`, formatting and relevant Jest tests. Kotlin
  changes require ktlint and, when available, Android compilation.
- API changes: regenerate the OpenAPI/TypeScript contract with
  `scripts/gen-openapi.sh`; check the shared client and consumers.
- Test observable behavior and failure paths. Prefer a real collaborator when it
  is cheap; fake external I/O boundaries, not the very workflow being tested.
- Do not count a mock call, a no-panic smoke test, a copied private constant, or
  a derived serde round-trip as sufficient coverage of a user-facing workflow.
- For important regression tests, identify the defect they detect; when practical,
  temporarily reintroduce that defect and verify the test fails, then restore it.
- Keep fixtures deterministic, clean up global mocks, and assert that errors do
  not destroy existing data or report false success.
- Remove tests of deliberately deleted behavior rather than preserving obsolete
  implementations or a permanent inventory of dead endpoints to satisfy them.

Send one `dunstify "takusu agent" "<short result or question>"` notification
when finished or when user input is needed.

## Further guidance

Read topic-specific documentation when it helps, not as an obligatory checklist.
Project notes live under `.devin/docs/`; helper scripts are described in
[.devin/rules/agent-helpers.md](.devin/rules/agent-helpers.md).
Follow [mobile/AGENTS.md](mobile/AGENTS.md) when changing mobile code.
