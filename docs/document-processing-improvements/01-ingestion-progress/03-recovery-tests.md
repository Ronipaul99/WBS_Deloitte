# 1.3 Verify long jobs and recovery

[Implementation index](../README.md)

**Outcome.** Browser coverage exercises the reported long-running upload with a simulated clock and verifies safe recovery.

## Implementation

1. In [ingestion workflow tests](../../../WBS_UI/tests/ingestion-workflow.spec.ts), update the case that currently expects a full-screen error at 120 seconds. Keep one test for the bounded polling helper used by other operations.
2. Script SCANNING → EXTRACTING → EMBEDDING. Keep EMBEDDING healthy for nine simulated minutes, then return PERSISTING → ACTIVATING → COMPLETED. Assert one ingestion POST throughout, continuous progress visibility, and eventual completion. Step 2 of the next fix owns navigation after completion.
3. Inject a timeout and two 503s between successful responses. Assert the stage persists, backoff increases, manual and focus refresh do not overlap, and recovery does not submit work. Exercise an offline tab and a response that arrives after logout or a tenant switch.
4. Return a newer run, a permission denial, a cancellation, and a retry with a new attempt number in separate cases. Assert that each has its own outcome and old data cannot appear under a new identity.

## Verification and rollout

From `WBS_UI` run `npx.cmd playwright test tests/ingestion-workflow.spec.ts tests/external-summary-progress.spec.ts` and `npm.cmd run build`. On staging, leave a long document open and briefly disconnect the browser. Record the longest stale display, maximum concurrent GETs per tab, and number of ingestion POSTs.

Release this UI change independently. If polling load grows unexpectedly, lengthen the bounded backoff or revert this screen's observer option. An active worker job can finish through either UI version.
