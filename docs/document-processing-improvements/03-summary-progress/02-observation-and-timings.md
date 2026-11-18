# 3.2 Observe progress and measure the wait

[Implementation index](../README.md) · [Next step](03-recovery-and-rollout.md)

**Outcome.** The page continues observing long summaries and records enough timing information to locate the delay.

## Implementation

1. Apply the observation policy from fix 1 to summary status reads, using the existing 2–5 second healthy cadence as a starting point. Scope each read to tenant, document, workflow and request. Once a job ID is verified, enforce it on subsequent responses. Abort on navigation or scope change.
2. Show elapsed waiting time while visible. For this session measure from the click or first observed phase using a monotonic clock. After a reload, use a persisted server timestamp only if its meaning matches the label. The contract's `updated_at` can represent a job update and must not be treated as the original enqueue time.
3. Record browser observations for click, POST receipt, first verified queue/running state, first import-pending state, and review rendered. Label intervals as **observed**. A poll may skip a phase. Leave that interval unknown.
4. Correlate sampled server logs for request commit, dispatch, worker pickup, external acknowledgement, first verified job and committed import. Use request/job identifiers in scoped logs and low-cardinality phase/outcome fields in metrics. Compare timestamps within one clock domain. Report queue wait separately from remote generation, import, and browser rendering.
5. Keep validation at the review boundary. After IMPORTED, verify document, workflow, external request, job, summary and revision. Pass the verified in-memory result to [review](../../../WBS_UI/src/views/ReviewProjectSummaryScreen.tsx) for its first render, with normal fresh reads for reloads or revision changes. Discard the cached result on identity change.

## Checkpoint

A nine-minute running summary keeps updating. A status failure leaves the last confirmed message visible. Review opens from a committed matching result. Timings identify whether the longest interval falls before worker pickup, during generation, during import or during rendering.
