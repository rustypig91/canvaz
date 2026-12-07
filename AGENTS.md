# Repository guidance

- Prefer `apply_patch` for source edits.
- Preserve existing line endings during feature and bug-fix work. Put line-ending normalization in a dedicated commit.
- Before reporting completion, verify the Git diff for your changes. List any changed files omitted from the Codex activity badge, including files edited through shell commands.

## Pull request reviews

- Check GitHub Actions for the current PR head commit. Use the existing check results, and read relevant job logs or annotations when a check fails.
- For reviews that make no code changes, rely on the PR checks unless the user requests local verification. When you change code, run the tests and checks relevant to the affected behavior before pushing. Run broader suites when the scope of the change warrants them.
- After pushing a fix, check GitHub Actions for the new PR head.
- Report checks that are pending, missing, or unavailable. Wait for CI to finish only when the user asks you to monitor it.
