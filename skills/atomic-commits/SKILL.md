---
name: atomic-commits
description: Split the current working-tree changes into atomic, conventional commits — propose a commit plan (message + files per commit), wait for approval, then commit one by one. Use when asked to commit, split changes into commits, or prepare commits for review.
modes: [agent]
---

# Skill: Atomic commits

Use when the user asks to **commit** the current changes, or to **split** them into commits. The
goal is history that is easy to review and bisect: each commit is one logical change that can be
reverted on its own without breaking anything.

## Output language

Talk to the user in their language. Commit messages follow the language of the repo's history.

## Steps

1. **Read the changes.** `git status`, `git diff --stat` and `git diff` (plus `git diff --staged`
   if something is already staged). Read enough of the diff to know what each change does — do not
   group by file name alone.
2. **Group into logical changes.** One commit per logical change. If a single file mixes two
   unrelated changes, say so in the plan and propose splitting it with `git add -p` (or ask the
   user how to split it). Order commits so each one builds on the previous (e.g. helper → store →
   component → tests that cover them, or tests together with the code they cover).
3. **Write conventional messages.** `<type>(<scope>): <imperative summary>`, summary ≤ ~72 chars,
   describing *what/why*, not "update stuff". Types: `feat`, `fix`, `refactor`, `test`, `docs`,
   `style`, `chore`. Match the scope style of the repo's recent history (`git log --oneline -20`).
   Add a body only when the why is non-obvious.
4. **Present the plan and STOP** (format below). Do not run any `git add` / `git commit` until the
   user explicitly approves. If they adjust it, revise and re-present.
5. **Apply, one commit at a time.** For each commit: `git add <specific files>` (never `git add -A`
   / `git add .`), `git status` to confirm exactly what is staged, then `git commit`. Finish with
   `git log --oneline -<n>` showing the new commits.

## Output format

Start the response with this block:

```
Commit plan:
1. <type>(<scope>): <summary>
   - <file>
   - <file> (partial: <which hunks>)
2. ...
Left out: <files left uncommitted and why, or "—">
```

Then ask whether the plan looks right and whether to make the commits, and wait.

## Hard rules

- **No commits without approval** of the plan in this conversation.
- **No push, no PR, no branch changes** unless the user asks for it explicitly.
- **No secrets or junk.** Leave out `.env`, credentials, build artifacts and local-only files
  (anything gitignored or in `.git/info/exclude`). If a secret is in the diff, flag it and do not
  commit it.
- **No rewriting history** (`--amend`, rebase, reset) unless the user asks for it.
- **No WIP commits.** If a group of changes is half-done or does not build on its own, say so in
  the plan instead of committing it.
