# G2 Capture-Timing Policy Candidate — 2026-12-15

Status: **LOCAL CANDIDATE ONLY. G1 remains IN PROGRESS; formal G2 remains NOT STARTED.** This change does not establish a measured performance improvement.

## Change

The host video-quality policy can consume the native capture-reply P95 and WebView render-submit P95 already reported by the authorized host session. A host-local monotonically increasing revision identifies each newly received timing summary. The policy consumes capture timing pressure at most once per revision, so repeated WebRTC stats samples cannot turn one report into a sustained-pressure streak or repeatedly trigger an emergency downgrade. The existing five-second freshness bound remains in the host peer; network and encoder samples continue to be observed on their existing cadence.

Missing, invalid, duplicate, or older timing revisions do not add capture pressure. Existing recovery still requires its regular healthy network samples. The current timing thresholds are provisional policy inputs, not device-calibrated limits. Capture reply time includes waiting/copy/IPC work; render-submit time measures CPU-side command submission, not GPU completion, presentation, or display scanout.

## Local verification

- `node --experimental-transform-types --test src/connectionQuality.test.ts` — PASS, 25/25.
- `npm run build` — PASS. Vite reports the existing >500 kB JavaScript chunk advisory.
- `git diff --check` — PASS for the current worktree.
- Physical two-PC sessions, packaged WebView behavior, TLS/CA, real media quality, sustained performance, and input-to-display latency — NOT VERIFIED.

This candidate does not change service addresses, automatically connect, or alter authorization. No formal G2 acceptance or performance claim follows from these automated checks.
