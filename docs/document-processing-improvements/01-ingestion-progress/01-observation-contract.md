# 1.1 Define the observation contract

[Implementation index](../README.md) · [Next step](02-processing-screen.md)

**Outcome.** A document can take nine minutes to process while an open tab continues to observe the same job. A slow or failed status request has its own recovery path.

## Implementation

1. Trace the current deadline in [pollResource](../../../WBS_UI/src/services/polling.ts). It covers the entire loop. Other callers use that bounded behavior for uploads, summary submission recovery, and other work. Introduce an explicit long-running observation option for opted-in screens and keep the existing default for callers that expect a terminal timeout.
2. Separate the component lifetime from each GET. Give each request a child abort controller and a deadline. As initial tuning values, use a 15-second read deadline, the existing healthy polling interval, and jittered backoff up to 30 seconds for transient failures. Honor a server retry delay when supplied. Release timers and event listeners on every outcome.
3. Define what the observer reports: waiting for the first response, observing a validated run, reconnecting with a last known result, terminal result, or access/identity failure. Keep the last successful **observation time** separate from the worker's **update time**.
4. Retry network interruptions, read timeouts, rate limiting, and temporary server failures. After the API client's normal authentication refresh, surface a continuing 401 or 403. Treat a missing document, a different run, or an unsupported payload as requiring a fresh workflow lookup. Never apply that payload to the old run.
5. Allow one request in flight per observer. On logout, workspace change, navigation, or unmount, cancel scheduled and active work. If a response arrives late, compare the observer identity before publishing it.

## Checkpoint

With a fake clock, hold a valid job in EMBEDDING for nine minutes. Successful responses continue past minute two. A hung GET times out individually. Aborting the observer clears timers and ignores a late result. Existing bounded polling tests still pass.
