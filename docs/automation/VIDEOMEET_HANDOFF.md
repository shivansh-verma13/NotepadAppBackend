# VideoMeet: first modernization slice

## Current checkpoint — December 14, 2026

- **Done:** Notes loading and password recovery are deployed. The production smoke checks passed. Delivery to a real recovery inbox has not been verified; do not claim it was. Notes is no longer the modernization target.
- **Ready in GitHub:** [Backend PR #9](https://github.com/shivansh-verma13/NotepadAppBackend/pull/9) was merged. The [reviewed launcher bundle](https://github.com/shivansh-verma13/NotepadAppBackend/tree/d869db490624a6463f5a0e61d4791884de43f682/docs/automation) pins the three files to sync: `Run-Modernization.ps1`, `workflow.md`, and `progress.json`. The checkpoint selects VideoMeet and the `upgrade/videomeet-v1` branch in both repos.
- **Pending on Windows:** No local sync or VideoMeet smoke run has been verified. Keep the existing **Daily project modernization** task at **8:00 a.m. Asia/Kolkata**; do not create a second task.
- **Next action for Codex on Windows:** Find the existing task and its launcher path. Confirm it is idle, pause it, back up the launcher, and replace only the three files above from the pinned revision. Keep credentials, working directory, and run history in place. From the local launcher directory, run `pwsh -File Run-Modernization.ps1 -CheckOnly`, then `pwsh -File Run-Modernization.ps1 -SmokeTest`. Confirm the smoke run targeted both VideoMeet repos on the expected branch before re-enabling the task. If checks fail, report the failure and keep the task paused or restore the backup. Report both check outcomes; do not run an engineering pass, merge, or deploy during the sync.
- **Next engineering slice after sync:** Fix two-person call signaling and hang-up/reconnect cleanup, then verify with multi-client regression tests and a synthetic two-browser call. No code from that slice is claimed complete here.

## Scope

- Frontend: [Video-Meet](https://github.com/shivansh-verma13/Video-Meet), application under `frontend/webrtc`.
- Signaling backend: [VideoMeetBackend](https://github.com/shivansh-verma13/VideoMeetBackend). The browser currently targets the Render service for this repository. The older `server/` copy in Video-Meet is not the initial target.
- Review branch in both repositories: `upgrade/videomeet-v1`. Do not deploy or merge as part of an unattended run.

## Baseline and acceptance

The current signaling server broadcasts a call-ended event when any browser disconnects, with no call membership to scope that event. The frontend installs an answer listener when dialing and reloads the page to hang up. The backend currently has no runnable test suite. These are source observations, not results from a live WebRTC call.

For the first slice, test the current behavior locally, then add call-scoped signaling and cleanup. A caller and callee can start, accept and end a call, then make another call without refreshing. A third client connecting or disconnecting must not interrupt them. Clear peer/listener state on hang-up and unmount. Add automated multi-client regression coverage and verify two-browser behavior with synthetic media. If real media or connectivity cannot be verified, say exactly what is missing.

Recording, transcription, AI features, production deployment and new services are not part of this slice. Return with verified branch/PR evidence before expanding scope.

## Notes recovery release guard

Publish the backend first using a merge commit, and wait for the exact compatible Render commit to pass CI and report ready. The frontend release gate then verifies that backend version before publishing. If the UI must be rolled back after recovery is enabled, keep the version-aware backend running: a backend without session-version checks would no longer reject old sessions revoked by a reset. No recovery DB migration, credential transfer, or production password change is part of the handoff.
