import { expect, test } from '@playwright/test';
import type { ObservationState } from '../src/services/polling';

test.beforeEach(async ({ page }) => {
  await page.route('**/observer-test', (route) => route.fulfill({ contentType: 'text/html', body: '' }));
  await page.goto('/observer-test');
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
});

test('observes a validated run for nine minutes and keeps the worker and observation times distinct', async ({ page }) => {
  const result = await page.evaluateHandle(async () => {
    const path = '/src/services/polling.ts';
    const { pollResource } = await import(path) as typeof import('../src/services/polling');
    const start = Date.now();
    const states: ObservationState<{ run: string; stage: string; updatedAt: number }>[] = [];
    const done = pollResource({
      signal: new AbortController().signal,
      request: async () => ({
        run: 'original', stage: Date.now() - start >= 540_000 ? 'COMPLETED' : 'EMBEDDING', updatedAt: start,
      }),
      isTerminal: (value) => value.stage === 'COMPLETED',
      observation: { accepts: (value) => value.run === 'original', onState: (state) => states.push(state) },
    });
    return { done, states };
  });
  await page.clock.runFor(545_000);
  const summary = await result.evaluate(async ({ done, states }) => {
    const last = states.at(-1);
    return {
      stage: (await done).stage, first: states[0].phase, last: last?.phase,
      elapsed: last?.phase === 'terminal' ? last.last.observedAt - last.last.value.updatedAt : 0,
    };
  });
  expect(summary).toMatchObject({ stage: 'COMPLETED', first: 'waiting', last: 'terminal' });
  expect(summary.elapsed).toBeGreaterThanOrEqual(540_000);
});

test('aborts a hung GET, reconnects with the last good value, and ignores late reads after cancellation', async ({ page }) => {
  const result = await page.evaluateHandle(async () => {
    const path = '/src/services/polling.ts';
    const { pollResource } = await import(path) as typeof import('../src/services/polling');
    const lifetime = new AbortController();
    const states: ObservationState<number>[] = [];
    const reads: AbortSignal[] = [];
    const late: Array<(value: number) => void> = [];
    const done = pollResource({
      signal: lifetime.signal,
      request: async (signal) => {
        reads.push(signal);
        if (reads.length === 1) return 7;
        return new Promise<number>((resolve) => late.push(resolve));
      },
      isTerminal: () => false,
      observation: { accepts: (value) => value === 7, onState: (state) => states.push(state) },
    }).catch((error) => error === lifetime.signal.reason);
    return { lifetime, done, states, reads, late };
  });
  await page.clock.runFor(15_799);
  expect(await result.evaluate(({ reads }) => reads.map((read) => read.aborted))).toEqual([false, false]);
  await page.clock.runFor(2_000);
  expect(await result.evaluate(({ reads, states }) => ({
    aborted: reads.map((read) => read.aborted), state: states.at(-1),
  }))).toMatchObject({ aborted: [false, true, false], state: { phase: 'reconnecting', last: { value: 7 } } });
  expect(await result.evaluate(async ({ lifetime, done, late }) => {
    lifetime.abort();
    late.forEach((resolve) => resolve(999));
    return await done;
  })).toBe(true);
  await page.clock.runFor(60_000);
  expect(await result.evaluate(({ reads, states }) => [reads.length, reads.at(-1)?.aborted, states.map(s => s.phase)]))
    .toEqual([3, true, ['waiting', 'observing', 'reconnecting']]);
});

for (const failure of ['401', '403', '404', 'different run', 'unsupported payload']) {
  test(`stops without publishing an invalid update on ${failure}`, async ({ page }) => {
    const result = await page.evaluate(async (failure) => {
      const path = '/src/services/polling.ts';
      const api = '/src/services/apiClient.ts';
      const { pollResource } = await import(path) as typeof import('../src/services/polling');
      const { ApiError } = await import(api);
      const phases: string[] = [];
      const updates: string[] = [];
      await pollResource({
        signal: new AbortController().signal,
        request: async () => {
          if (/^\d+$/.test(failure)) throw new ApiError('Read denied', Number(failure));
          return failure;
        },
        isTerminal: () => false,
        observation: { accepts: (value) => value === 'expected run', onState: (state) => phases.push(state.phase) },
        onUpdate: (value) => updates.push(value),
      }).catch(() => {});
      return { phases, updates };
    }, failure);
    expect(result).toEqual({ phases: ['waiting', ['401', '403'].includes(failure) ? 'access-failure' : 'lookup-required'], updates: [] });
  });
}

test('retries transient failures and respects a server retry date beyond the backoff cap', async ({ page }) => {
  const run = await page.evaluateHandle(async () => {
    const path = '/src/services/polling.ts';
    const api = '/src/services/apiClient.ts';
    const { pollResource } = await import(path) as typeof import('../src/services/polling');
    const { apiRequest } = await import(api) as typeof import('../src/services/apiClient');
    const delays: number[] = [];
    const calls: number[] = [];
    window.fetch = async () => {
      calls.push(Date.now());
      if (calls.length === 1) throw new TypeError('network unavailable');
      if (calls.length === 2) return new Response('', { status: 503 });
      if (calls.length === 3) return new Response('{}', { status: 429, headers: {
        'Retry-After': new Date(Math.ceil(Date.now() / 1000) * 1000 + 60_000).toUTCString(),
      } });
      return Response.json('done');
    };
    const done = pollResource({
      signal: new AbortController().signal,
      request: (signal) => apiRequest<string>('/test', { signal }),
      isTerminal: () => true,
      observation: { accepts: (value) => value === 'done', onState: (state) => {
        if (state.phase === 'reconnecting') delays.push(state.retryInMs);
      } },
    });
    return { calls, delays, done };
  });
  // Body decoding runs on the browser event loop. Advance the fake clock only
  // once the observer has consumed the response and scheduled that retry.
  for (let attempt = 0; attempt < 3; attempt++) {
    await expect.poll(() => run.evaluate(({ delays }) => delays.length)).toBe(attempt + 1);
    const delay = await run.evaluate(({ delays }) => delays[delays.length - 1]);
    await page.clock.runFor(delay);
  }
  const { delays, calls, value } = await run.evaluate(async ({ delays, calls, done }) => ({ delays, calls, value: await done }));
  expect(value).toBe('done');
  expect(delays).toHaveLength(3);
  expect(calls).toHaveLength(4);
  expect(calls[3] - calls[2]).toBeGreaterThanOrEqual(60_000);
});
