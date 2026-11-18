# 3.3 Verify recovery and isolate queue delays

[Implementation index](../README.md)

**Outcome.** Each state maps to one understandable screen, and queue changes can be justified with observed timings.

## Verification

1. Extend [summary progress tests](../../../WBS_UI/tests/external-summary-progress.spec.ts) with a slow POST, lost acknowledgement, explicit rejection, delayed job visibility, verified queue, running, 100% while still running, import pending, imported, stale identity and cancellation. Assert the visible label and POST count at each transition.
2. In the lost-ack case, first return a workflow with the saved request and verify tracking resumes with one POST total. Separately test an authoritative rejection or a server-confirmed safe retry. Verify the UI can recover when the checkpoint stays mounted.
3. Test reload, hiding and reopening the tab, lost read permission, and a late previous-document response. On import, compare request counts from final progress to the first review render and check the matched summary revision.
4. From `WBS_UI` run `npx.cmd playwright test tests/external-summary-progress.spec.ts tests/external-summary-review.spec.ts` and `npm.cmd run build`. In staging, repeat once with an idle worker and once with an ingestion already occupying it. Record timing distributions by phase.

## Conditional worker changes

The [Oracle worker](../../../deploy/oracle/compose.services.yml) has concurrency one and the [reconciliation tasks](../../../backend/app/worker.py) have 60-second schedules. If the staging trace shows submission waiting behind ingestion, route short submission/tracking tasks to a separately consumed queue. Start that consumer before changing routing. Verify delivery and drain both queues during rollback. Check host memory and CPU during overlapping work.

If most elapsed time is between confirmed external completion and import, enqueue an idempotent import on verified completion and retain periodic reconciliation for recovery. Exercise duplicate delivery and worker restart against the existing import guards. Release those backend changes separately from the UI. A slow external model call belongs with the summary-service owner.
