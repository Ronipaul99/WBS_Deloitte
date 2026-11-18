# 2.1 Recognize completion once

[Implementation index](../README.md) · [Next step](02-workflow-navigation.md)

**Outcome.** A matching completed run starts one read of the next workflow checkpoint, including when the first response received is already terminal.

## Implementation

1. In [the processing screen](../../../WBS_UI/src/views/ProcessingProjectDocumentScreen.tsx), locate the successful terminal result and the footer's **Continue saved work** action. Use the validated completed job and run as the transition signal. A 100% percentage by itself is insufficient.
2. Give the continuation callback an awaitable result and abort signal. Supply it only when a saved workflow ID exists. A legacy session can use its existing completion and back controls.
3. Record whether this mounted workflow/run is idle, resolving, resolved, or had a recoverable lookup failure. Deduplicate terminal polls, an already-completed initial snapshot and button clicks. Include effect cleanup and React development remount behavior in the design. A cancelled lookup must be eligible for a new attempt on a valid remount.
4. Render *Document processed. Preparing summary options…* immediately. Preserve the document name and Back action. Stop ingestion polling after confirmation. On lookup failure expose **Check next step** and retry the same workflow read.
5. Clear the in-flight continuation when the user leaves. A delayed callback must not navigate someone who already opened a different project.

## Checkpoint

Delayed workflow responses keep a visible completed state. A summary request count of zero is expected in every terminal-ingestion scenario until the user explicitly selects Generate Summary.
