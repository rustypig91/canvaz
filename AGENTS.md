# Repository guidance

- Prefer `apply_patch` for source edits.
- Use LF line endings for all text files. Put line-ending normalization in a dedicated commit.
- Before reporting completion, verify the Git diff for your changes. List any changed files omitted from the Codex activity badge, including files edited through shell commands.

## Screenshot demo

- The demo is used for advertising and release screenshots. It must look exactly like the real app in the same state. Use the same UI and status logic for both. Never add a “Demo” state, badge, watermark, or other visible demo-only treatment.
- Keep simulated data and hardware isolation behind the scenes. When changing the UI, compare the screenshot scene with a running capture whose view is paused. Both should show “Capturing” and “View paused” with identical control styling.

## Tooltips

- Use the native `title` tooltip for routine help, including form fields, abbreviations, units, and explanations of controls. Follow the examples in **Diagnostics → UDS**.
- Reserve app-rendered tooltips (`data-tip` and custom status popovers) for important live information that needs immediate visibility, such as bus health and the J1939 fault summary in the footer.

## Pull request reviews

- Check GitHub Actions for the current PR head commit. Use the existing check results, and read relevant job logs or annotations when a check fails.
- For reviews that make no code changes, rely on the PR checks unless the user requests local verification. When you change code, run the tests and checks relevant to the affected behavior before pushing. Run broader suites when the scope of the change warrants them.
- After pushing a fix, check GitHub Actions for the new PR head.
- Report checks that are pending, missing, or unavailable. Wait for CI to finish only when the user asks you to monitor it.

## Catching regressions before another review

- Keep PRs focused. Before requesting review, compare the full diff against the issue's acceptance criteria and walk the affected user flows through their normal entry points. Split large changes into independently testable PRs when practical.
- On the first review, inspect the full base-to-head diff and the affected callers and tests. On re-review, read prior findings and start with the changes since the last reviewed commit and the behavior they affect. Reopen a resolved finding only when new evidence shows it still applies. Review the full diff again when the scope changes substantially or the user requests it.
- Report a finding when you can identify a supported scenario, the code that causes it, and a concrete impact. Mark style preferences and optional cleanup as non-blocking. When asked to fix findings, batch the confirmed issues and make one final pass over the fixes and affected paths before pushing. End the review when that pass finds no further actionable regressions.
- When existing coverage would miss a confirmed bug, add a focused regression test and verify that it fails before the fix and passes afterward when practical. For capture changes, check the affected transitions between running, stopped and reopened, and verify that related views agree on which data is retained. Put recurring mechanical checks in CI when practical.

See [OpenAI's Codex review rules](https://developers.openai.com/blog/custom-code-review-rules-for-codex), [GitHub's PR review guidance](https://docs.github.com/en/pull-requests/concepts/helping-others-review-your-changes), and [Google's review standard](https://google.github.io/eng-practices/review/reviewer/standard.html).
