# 2.2 Resolve the next screen

[Implementation index](../README.md) · [Next step](03-handoff-tests.md)

**Outcome.** The server's workflow state determines which screen opens and which actions the current user can take.

## Implementation

1. Adapt the [App workflow continuation](../../../WBS_UI/src/App.tsx) to pass the signal and await [resumeWorkflow](../../../WBS_UI/src/services/workflowApi.ts). Its current inline callback discards the promise. Keep lookup errors local to the completed document when recovery is possible.
2. Apply the returned session only while the original tenant, project, document, workflow and run still match the active view. If a concurrent action has advanced that same workflow, follow its authoritative resume screen. If the source run changed, resolve the replacement explicitly before displaying a next action.
3. For an INGESTED checkpoint, reuse [WorkflowCheckpointScreen](../../../WBS_UI/src/views/WorkflowCheckpointScreen.tsx). Render **Generate summary** when the server includes `start_summary` and the user has the matching permission. Route an existing summary request to its progress view and an imported review-ready result to review.
4. Keep the existing document context and move focus to the next action or screen heading after navigation. A read-only user needs a truthful completed state and project navigation even when no action is available.
5. Commit the validated session and its recovery identifiers together. A refresh during the handoff should reconstruct the server checkpoint. Reuse the session already fetched for navigation.

## Checkpoint

One successful lookup renders the next authorized action. Slow, denied, replaced, legacy and already-advanced workflows each have a defined destination. The completion handoff makes no generation POST.
