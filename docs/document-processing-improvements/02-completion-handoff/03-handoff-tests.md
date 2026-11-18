# 2.3 Verify the completion handoff

[Implementation index](../README.md)

**Outcome.** The first usable Generate Summary action follows completion without a second confirmation screen.

## Verification

1. Extend [workflow polish coverage](../../../WBS_UI/tests/workflow-polish.spec.ts) with the full transition from an active ingestion. Its existing saved-checkpoint scenario begins at INGESTED and cannot catch defects in the live handoff.
2. Hold the checkpoint GET after COMPLETED. Assert that *Preparing summary options* appears on the completed document. Release the GET, then assert the action is visible and keyboard focus reaches it. Count one successful checkpoint lookup for that transition and zero summary POSTs.
3. Exercise refresh before the checkpoint arrives, a 503 followed by **Check next step**, duplicate completion events, and navigation away during the delayed GET. Verify navigation does not jump back.
4. Return three server checkpoints: INGESTED without summary permission, SUMMARIZING with a request, and review-ready with a committed summary. Verify each opens its corresponding state. Exercise a legacy session with no workflow ID.
5. From `WBS_UI` run `npx.cmd playwright test tests/ingestion-workflow.spec.ts tests/workflow-polish.spec.ts`. Repeat using a narrow viewport and keyboard navigation.

## Rollout decision

Measure elapsed browser time from receipt of the terminal status to the first visible checkpoint action, plus the checkpoint GET duration. A healthy handoff takes one successful lookup and a render. Additional polling cycles, repeated GETs, or a blank panel are regressions. Restoring manual continuation provides a UI-only rollback.
