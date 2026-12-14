# Daily project modernization

The existing Windows desktop task is named Daily project modernization and was configured for 8:00 AM Asia/Kolkata daily. The scheduler invokes the local copy of this directory; a GitHub update alone does not update your Windows launcher. The computer must be awake with the app running; this chat can be closed. Scheduling may be delayed by platform load, unavailable machine or account usage limits. No always-on cloud execution is claimed. The task invokes this wrapper to perform actual engineering, not a reminder.

Manual: run pwsh -File Run-Modernization.ps1 from this directory (or its absolute path). Use -CheckOnly for prerequisite/lock verification; -SmokeTest for an authenticated read-only CLI trial. Scheduled view also supports Run now. Pause there or set paused=true in progress.json; resume by reverting it. No push event triggers another engineering run.

Each run obtains an exclusive OS file lock, clones both active repositories into a unique runs directory, validates GitHub login, sets repository-local verified identity and executes Codex with approval review/sandbox enabled. All subprocesses share a 45-minute limit; timeout terminates the process tree. No raw tool output is logged. result.json records safe exit metadata, summary.md records the agent's safe report, and repository upgrade logs provide durable continuation. Failed checkouts remain for recovery; no automated deletion or force push. Review and remove recoverable stale checkouts manually when no longer useful.

Current GitHub author: Shivansh Verma, 115868006+shivansh-verma13@users.noreply.github.com, derived from verified account ID 115868006. Dedicated upgrade branches and PRs are used; no automatic merge. Meaningful verified work should produce a commit on successful days; blocked/skipped days produce an honest result. Feature-branch commits may not appear in the contribution graph until merged into an eligible default branch.

Current credentials use existing Codex ChatGPT authentication and OS gh/git authentication, no API key in prompts/source/logs. Actual token-level access is not narrowed by a policy file; see DECISIONS.md for least-privilege fine-grained credentials. Approvals can block unattended network or other actions; report those instead of bypassing them. Secrets for live projects stay in their existing approved hosting environments. No secrets are copied to run checkouts. See BACKLOG.md and workflow.md for release criteria and exclusions.

Windows PowerShell 5.1 execution policy blocks local scripts on this computer. Use the installed PowerShell 7 (pwsh), which passed prerequisite and lock checks; do not disable execution policy.

Verification: scheduler created and re-read as ACTIVE, Windows timezone India Standard Time (+05:30), prerequisite checks passed, second-run exclusive-lock skip passed, and authenticated noninteractive read-only Codex execution passed (53 seconds). Both repositories were cloned to an isolated run directory. No unattended engineering delivery or elapsed 45-minute timeout test is claimed; the termination path is implemented. First engineering slice was implemented and checked interactively, then pushed as two substantive commits. Run summaries do not include raw tool output.

## Switch the existing Windows task to VideoMeet

The current source checkpoint is [progress.json](progress.json); see [the VideoMeet handoff](VIDEOMEET_HANDOFF.md) for the first slice. This replaces the Notes target only after its loading and recovery release is verified. Do not create a second task or switch the Windows launcher while the Notes release is pending.

1. In the existing scheduled task, find the local absolute path of `Run-Modernization.ps1` and confirm no run is active. Keep the existing task name, working directory and 8:00 a.m. Asia/Kolkata schedule.
2. Back up the launcher directory. Replace `Run-Modernization.ps1`, `workflow.md` and `progress.json` together from the same reviewed Git revision. Leave existing `runs` and any machine-specific credentials in place.
3. Run `pwsh -File Run-Modernization.ps1 -CheckOnly` from the launcher directory. For a read-only targeting check, run it with `-SmokeTest` and confirm that both VideoMeet branches were cloned and the summary names VideoMeet. Then leave the existing schedule enabled.

The backup is the rollback: pause the task before replacing the three files and preserve the prior run history.
