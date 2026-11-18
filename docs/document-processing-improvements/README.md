# Document processing improvement plan

Use the five workstreams below to implement the improvements proposed for WBS document ingestion and summary generation. Each numbered step has its own file, with implementation instructions and a concrete verification outcome. Timing and quality figures refer to the earlier local 110-page RFP replay.

| Fix | First step | Second step | Third step |
|---|---|---|---|
| Keep ingestion progress visible | [1.1 Define the observation contract](01-ingestion-progress/01-observation-contract.md) | [1.2 Keep the processing screen mounted](01-ingestion-progress/02-processing-screen.md) | [1.3 Verify long jobs and recovery](01-ingestion-progress/03-recovery-tests.md) |
| Open Generate Summary after ingestion | [2.1 Recognize completion once](02-completion-handoff/01-completion-trigger.md) | [2.2 Resolve the next screen](02-completion-handoff/02-workflow-navigation.md) | [2.3 Verify the completion handoff](02-completion-handoff/03-handoff-tests.md) |
| Explain the wait after Generate Summary | [3.1 Map submission and provider states](03-summary-progress/01-state-projection.md) | [3.2 Observe progress and measure the wait](03-summary-progress/02-observation-and-timings.md) | [3.3 Verify recovery and isolate queue delays](03-summary-progress/03-recovery-and-rollout.md) |
| Reduce embedding time | [4.1 Build a comparable baseline](04-embedding-batches/01-baseline.md) | [4.2 Batch by length and restore source order](04-embedding-batches/02-batch-order.md) | [4.3 Verify retrieval parity and roll out](04-embedding-batches/03-parity-and-rollout.md) |
| Improve the evidence for Q005 | [5.1 Trace the evidence and label the evaluation set](05-constraint-evidence/01-trace-and-label.md) | [5.2 Retrieve constraints and compose a cited answer](05-constraint-evidence/02-retrieve-and-compose.md) | [5.3 Evaluate answer quality and release](05-constraint-evidence/03-evaluate-and-release.md) |

## Delivery order

1. Ship fixes 1 and 2 together or sequentially. They cover the two-minute interruption and the extra click after ingestion. Keep Generate Summary as an explicit user action.
2. Use the same observation behavior for fix 3. The UI can ship with the current API. Measure submission, worker pickup, provider execution and import before changing queue topology.
3. Run fix 4 independently in the ingestion worker. The local trial saved about 65 seconds of embedding time on one native PDF. Verify the improvement on the deployment CPU and on other document types.
4. Start the evidence audit in fix 5 alongside the UI work. Production retrieval and prompt changes belong to the external summary service. Use this repo for the question definition, reference retrieval, import validation and UI review.

## Verification environments

Use mocked Playwright workflow tests for browser state transitions, the local packaged model and disposable storage for vector parity, and an authorized staging integration for external summary quality. The implementation steps describe future work. Production queue timings and corpus-wide retrieval parity still require measurement.
