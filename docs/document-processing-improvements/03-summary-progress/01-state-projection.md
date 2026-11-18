# 3.1 Map submission and provider states

[Implementation index](../README.md) · [Next step](02-observation-and-timings.md)

**Outcome.** Someone who clicks Generate Summary can tell whether the browser is sending, the application has saved the request, or the external service is doing work.

## Implementation

1. Show **Submitting summary request** synchronously in [the checkpoint action](../../../WBS_UI/src/views/WorkflowCheckpointScreen.tsx). Keep its single-submit guard. Retain the document on screen. When a successful POST yields a request ID, begin tracking that exact request immediately.
2. Centralize the display mapping used by [ExternalSummaryProgress](../../../WBS_UI/src/views/ExternalSummaryProgress.tsx). Apply terminal failure, stale identity, and explicit unavailable states before active-state mappings. Use the existing [status schema](../../../backend/app/schemas/external_summary_tracking.py).

| Confirmed evidence | User-facing state |
|---|---|
| POST in flight | Submitting summary request |
| Saved request, binding PENDING | Request saved. Waiting for acknowledgement |
| WAITING_FOR_JOB | Request acknowledged. Waiting for job visibility |
| VERIFIED and QUEUED | Waiting for summary worker |
| VERIFIED and IN_PROGRESS | Generating summary, with reported step and percentage |
| IMPORT_PENDING | Generation complete. Saving summary |
| IMPORTED with matching ID and revision | Opening saved summary |
| SUBMISSION_UNKNOWN, REJECTED, FAILED, CANCELLED, INVALID or STALE | Specific recovery or terminal message for that outcome |

3. A raw QUEUED value in the initial [submission response](../../../backend/app/services/external_summary_submission.py) can precede external job visibility. Only show worker queue progress after verification. For inconsistent provider completion use the existing consistency state and wait for authoritative import.
4. Treat a transport read failure separately from a reported terminal state. Keep the last confirmed status marked with its observation time. For a lost POST acknowledgement, read the saved workflow, bind any matching request, and keep the same retry identity when the server authorizes another attempt. Distinguish explicit rejection from an ambiguous network result.

## Checkpoint

A slow POST gives immediate feedback. A saved unverified request has no invented percentage. A verified queued job and a running job have different labels.
