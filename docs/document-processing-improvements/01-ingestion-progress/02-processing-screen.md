# 1.2 Keep the processing screen mounted

[Implementation index](../README.md) · [Next step](03-recovery-tests.md)

**Outcome.** The document name, processing stage and last confirmed progress stay visible through a temporary disconnection.

## Implementation

1. Opt [ProcessingProjectDocumentScreen](../../../WBS_UI/src/views/ProcessingProjectDocumentScreen.tsx) into the observer from step 1. Seed the view from the validated initial response. Key it by tenant, document, job and processing run. The [current ingestion endpoint](../../../backend/app/api/routes/ingestions.py) returns the newest run for a document, so validate all four identities, including tenant from request scope.
2. Replace the early full-screen error return for transient failures with an inline status, for example *Reconnecting. Last confirmed stage: Building search representation*. Use a status announcement when the connection state changes. Keep manual **Check now** available during backoff and coalesce it with scheduled reads.
3. When hidden, suspend or slow polling. On visibility or connectivity recovery, schedule one immediate GET. Coordinate visibility, online, and manual triggers through the same observer. Remove handlers on cleanup.
4. Display progress within the current attempt. Preserve the last known percentage on connection failure. On a confirmed retry, show attempt number and the new stage. A percentage that came from the previous attempt must not imply the new attempt has reached that stage. The worker currently emits fixed stage percentages.
5. Handle COMPLETED, FAILED and a returned CANCELLED distinctly. For a replaced run, offer **Open current workflow**. Clear protected content on access loss. A status check only reads the existing job.

## Checkpoint

During an outage the stage remains visible with an accessible reconnecting message. A successful subsequent read clears that message. The user can leave and resume the saved workflow. [Stage presentation](../../../WBS_UI/src/services/workflowPresentation.ts)
