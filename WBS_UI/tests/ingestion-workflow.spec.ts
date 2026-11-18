import { expect, test, type Page } from '@playwright/test';
import { ADMIN_PERMISSIONS, mockAuthenticatedUser } from './auth-mocks';
import { createProjectAndOpenWbs, mockWorkflowApi } from './workflow-mocks';
import type { IngestionStatusResponse } from '../src/services/workflowTypes';

async function startDocumentProcessing(page: Page) {
  await createProjectAndOpenWbs(page);
  const inputs = page.locator('input[type="file"]');
  await inputs.first().setInputFiles({
    name: 'project-scope.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('synthetic project scope'),
  });
  await page.getByRole('button', { name: 'Process Document' }).click();
}

async function setup(page: Page, options: Parameters<typeof mockWorkflowApi>[1] = {}) {
  await mockAuthenticatedUser(page);
  const state = await mockWorkflowApi(page, options);
  await page.goto('/');
  return state;
}

async function beginHealthyRun(page: Page, options: { pausedClock?: boolean } = {}) {
  const state = await setup(page, { ingestionStages: ['EMBEDDING'] });
  if (options.pausedClock) await pauseClock(page);
  const firstRead = page.waitForResponse(response => response.url().endsWith('/ingestions/current'));
  await startDocumentProcessing(page);
  await expect(page.locator('.wbs-proc-stage-label')).toHaveText('embedding');
  const status: IngestionStatusResponse = await (await firstRead).json();
  return { state, status };
}

async function pauseClock(page: Page) {
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
}

test('uploads the scope, starts ingestion once, and never uploads a template or starts summary or cancellation', async ({ page }) => {
  const state = await setup(page);
  await startDocumentProcessing(page);

  await expect(page.getByRole('heading', { name: 'Document processed successfully' })).toBeVisible();
  expect(state.documentUploads).toBe(1);
  expect(state.templateUploads).toBe(0);
  expect(state.ingestionStarts).toBe(1);
  expect(state.summaryStarts).toBe(0);
  expect(state.cancellationRequests).toBe(0);
  const documentIndex = state.requestPaths.findIndex((path) => path.endsWith('/documents'));
  const ingestionIndex = state.requestPaths.findIndex((path) => path.endsWith('/ingestions'));
  expect(documentIndex).toBeGreaterThanOrEqual(0);
  expect(ingestionIndex).toBeGreaterThan(documentIndex);
});

test('never moves displayed progress backward when the next stage reports a lower value', async ({ page }) => {
  await setup(page, {
    ingestionStages: ['SCANNING', 'SCANNING', 'SCANNING', 'EXTRACTING', 'EXTRACTING'],
    ingestionProgress: [20, 20, 20, 15, 15],
  });
  await startDocumentProcessing(page);

  const stage = page.locator('.wbs-proc-stage-label');
  await expect(stage).toHaveText('scanning');
  await expect(page.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '20');
  await expect(stage).toHaveText('extracting');
  await expect(page.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '20');
});

for (const stageName of ['QUEUED', 'SCANNING', 'EXTRACTING', 'CHUNKING', 'EMBEDDING', 'PERSISTING', 'ACTIVATING']) {
  test(`renders the ${stageName} server stage`, async ({ page }) => {
    await setup(page, { ingestionStages: [stageName] });
    await startDocumentProcessing(page);
    await expect(page.locator('.wbs-proc-stage-label')).toHaveText(stageName.toLowerCase());
    await expect(page.getByRole('heading', { name: 'Processing project document' })).toBeVisible();
  });
}

test('shows retry-wait as server-managed and exposes no ingestion retry or cancel command', async ({ page }) => {
  const stages = ['RETRY_WAIT'];
  const state = await setup(page, { ingestionStages: stages });
  await startDocumentProcessing(page);

  await expect(page.locator('.wbs-proc-stage-label')).toHaveText('retry wait');
  await expect(page.getByText('Waiting to resume', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /retry/i })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /cancel/i })).toHaveCount(0);
  stages.push('COMPLETED');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.getByRole('heading', { name: 'Document processed successfully' })).toBeVisible();
  expect(state.ingestionStarts).toBe(1);
});

test('maps permanent failures safely without rendering backend text or infrastructure details', async ({ page }) => {
  const state = await setup(page, {
    ingestionStages: ['FAILED'],
    ingestionErrorCode: 'DOCUMENT_MALFORMED',
  });
  await startDocumentProcessing(page);

  await expect(page.getByRole('heading', { name: 'Document processing stopped' })).toBeVisible();
  await expect(page.getByText('The document structure could not be read safely.')).toBeVisible();
  await expect(page.getByText(/private endpoint|object key|raw parser exception/i)).toHaveCount(0);
  await expect(page.getByRole('button', { name: /retry/i })).toHaveCount(0);
  expect(state.summaryStarts).toBe(0);
});

test('treats unknown server state conservatively and never fabricates success', async ({ page }) => {
  await setup(page, { ingestionStages: ['PRIVATE_INTERNAL_STATE'] });
  await startDocumentProcessing(page);

  await expect(page.getByRole('heading', { name: 'Processing status unavailable' })).toBeVisible();
  await expect(page.getByText('The latest processing status is temporarily unavailable. Your ingestion has not been restarted.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Document processed successfully' })).toHaveCount(0);
});

test('status recovery re-fetches without starting another ingestion', async ({ page }) => {
  const state = await setup(page, { ingestionStages: ['SCANNING'] });
  await startDocumentProcessing(page);
  await expect(page.locator('.wbs-proc-stage-label')).toHaveText('scanning');

  await page.reload();
  await expect(page.getByRole('heading', { name: 'Processing project document' })).toBeVisible();
  await expect(page.locator('.wbs-proc-stage-label')).toHaveText('scanning');
  expect(state.ingestionStarts).toBe(1);

  await page.getByRole('button', { name: 'Back to project' }).click();
  await expect(page.getByRole('region', { name: 'Project details' })).toBeVisible();
  // This fixture uses the legacy workflow. Reload resumes its saved session.
  await page.reload();
  await expect(page.locator('.wbs-proc-stage-label')).toHaveText('scanning');
  expect(state.ingestionStarts).toBe(1);
});

for (const terminal of [
  { stage: 'COMPLETED', heading: 'Document processed successfully' },
  { stage: 'FAILED', heading: 'Document processing stopped' },
]) {
  test(`restores a ${terminal.stage.toLowerCase()} ingestion after refresh without restarting it`, async ({ page }) => {
    const state = await setup(page, {
      ingestionStages: [terminal.stage],
      ingestionErrorCode: terminal.stage === 'FAILED' ? 'DOCUMENT_MALFORMED' : undefined,
    });
    await startDocumentProcessing(page);
    await expect(page.getByRole('heading', { name: terminal.heading })).toBeVisible();

    await page.reload();
    await expect(page.getByRole('heading', { name: terminal.heading })).toBeVisible();
    expect(state.ingestionStarts).toBe(1);
  });
}

test('aborts status work on navigation and suppresses its stale response', async ({ page }) => {
  const state = await setup(page, {
    ingestionStages: ['SCANNING', 'COMPLETED'],
    ingestionStatusDelayMs: 1_000,
  });
  await startDocumentProcessing(page);
  await expect(page.locator('.wbs-proc-stage-label')).toHaveText('scanning');

  await page.getByRole('button', { name: 'Back to project' }).click();
  await expect(page.getByRole('region', { name: 'Project details' })).toBeVisible();
  await page.waitForTimeout(1_200);
  await expect(page.getByRole('region', { name: 'Project details' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Document processed successfully' })).toHaveCount(0);
  expect(state.ingestionStarts).toBe(1);
});

test('tenant switch aborts polling and clears the scoped recovery context', async ({ page }) => {
  await mockAuthenticatedUser(page, {
    tenants: [
      {
        id: '00000000-0000-0000-0000-000000000002',
        name: 'Finance Workspace',
        slug: 'finance',
        role: 'ADMIN',
        permissions: ADMIN_PERMISSIONS,
      },
      {
        id: '00000000-0000-0000-0000-000000000001',
        name: 'Engineering Workspace',
        slug: 'engineering',
        role: 'ADMIN',
        permissions: ADMIN_PERMISSIONS,
      },
    ],
  });
  await mockWorkflowApi(page, { ingestionStages: ['SCANNING'] });
  await page.goto('/');
  await page.getByRole('button', { name: /Engineering Workspace/ }).click();
  await startDocumentProcessing(page);
  await expect(page.locator('.wbs-proc-stage-label')).toHaveText('scanning');

  await page.getByRole('button', { name: 'Open profile menu' }).click();
  await page.getByRole('menuitem', { name: 'Switch workspace' }).click();
  await expect(page.getByRole('heading', { name: 'Choose a workspace' })).toBeVisible();
  expect(await page.evaluate(() => Object.keys(sessionStorage))).toEqual([]);
});

test('transport recovery only checks status and preserves the original ingestion', async ({ page }) => {
  const options = {
    ingestionStages: ['SCANNING'],
    ingestionStatusHttpError: 503,
    ingestionStatusHttpErrorAfter: 2,
  };
  const state = await setup(page, options);
  await startDocumentProcessing(page);

  await expect(page.getByRole('status').filter({ hasText: 'Reconnecting' })).toBeVisible();
  await expect(page.getByText('project-scope.pdf', { exact: true })).toBeVisible();
  await expect(page.locator('.wbs-proc-stage-label')).toHaveText('scanning');
  options.ingestionStatusHttpError = 0;
  await page.getByRole('button', { name: 'Check now' }).click();
  await expect(page.getByText(/Reconnecting/)).toHaveCount(0);
  await expect(page.locator('.wbs-proc-stage-label')).toHaveText('scanning');
  expect(state.ingestionStarts).toBe(1);
  expect(state.summaryStarts).toBe(0);
});

test('keeps the same progress view throughout nine minutes of embedding and completes once', async ({ page }) => {
  const stages = ['SCANNING'];
  const state = await setup(page, { ingestionStages: stages });
  const workflowReads: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && /\/document-workflows\/(?!capabilities$)/.test(path)) {
      workflowReads.push(path);
    }
  });
  await pauseClock(page);
  await startDocumentProcessing(page);
  const stage = page.locator('.wbs-proc-stage-label');
  await expect(stage).toHaveText('scanning');
  const progress = await page.getByRole('progressbar').elementHandle();
  async function advance(next: string) {
    stages[0] = next;
    await page.clock.fastForward(5_000);
    await expect(stage).toHaveText(next.toLowerCase());
  }
  await advance('EXTRACTING');
  await advance('EMBEDDING');
  for (let minute = 0; minute < 9; minute++) {
    const previousReads = state.ingestionPolls;
    await page.clock.runFor(60_000);
    await expect.poll(() => state.ingestionPolls).toBeGreaterThan(previousReads);
    await expect(stage).toHaveText('embedding');
    expect(await progress.isVisible()).toBe(true);
    expect(state.ingestionStarts).toBe(1);
  }
  await advance('PERSISTING');
  await advance('ACTIVATING');
  await advance('COMPLETED');
  await expect(page.getByRole('heading', { name: 'Document processed successfully' })).toBeVisible();
  // The legacy upload has no workflow ID and stays on its completed processing view.
  await expect(page.getByRole('button', { name: 'Back to project', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Generate summary', exact: true })).toHaveCount(0);
  expect(workflowReads).toEqual([]);
  expect(state.summaryStarts).toBe(0);
  expect(state.ingestionStarts).toBe(1);
});

test('a new attempt displays its own stage and percentage', async ({ page }) => {
  const { state, status } = await beginHealthyRun(page);
  const current = { ...status, attempt_count: 2, stage: 'SCANNING', progress: 65 };
  await page.route('**/ingestions/current', route => route.fulfill({ json: current }));
  await expect(page.getByText('Attempt 2 of 3')).toBeVisible();
  await expect(page.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '10');

  await expect(page.locator('.wbs-proc-stage-label')).toHaveText('scanning');
  expect(state.ingestionStarts).toBe(1);
});

test('a replaced run is opened only after explicit selection', async ({ page }) => {
  const { state, status } = await beginHealthyRun(page);
  const current = { ...status, job_id: 'b0000000-0000-4000-8000-000000000023',
    processing_run_id: 'b0000000-0000-4000-8000-000000000024', stage: 'PERSISTING', progress: 80 };
  await page.route('**/ingestions/current', route => route.fulfill({ json: current }));
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.getByRole('button', { name: 'Open current workflow' })).toBeVisible();
  await expect(page.getByRole('progressbar')).toHaveCount(0);
  await page.getByRole('button', { name: 'Open current workflow' }).click();
  await expect(page.locator('.wbs-proc-stage-label')).toHaveText('persisting');
  await expect(page.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '80');
  expect(state.ingestionStarts).toBe(1);
});

test('cancellation stops observation of the original run', async ({ page }) => {
  const { state, status } = await beginHealthyRun(page, { pausedClock: true });
  let reads = 0;
  await page.route('**/ingestions/current', route => {
    reads++;
    return route.fulfill({ json: { ...status, status: 'CANCELLED', stage: 'FAILED' } });
  });
  await page.clock.fastForward(5_000);
  await expect(page.getByRole('heading', { name: 'Document processing cancelled' })).toBeVisible();
  const readsAtCancellation = reads;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.runFor(30_000);
  await expect(page.getByRole('progressbar')).toHaveCount(0);
  expect(reads).toBe(readsAtCancellation);
  expect(state.ingestionStarts).toBe(1);
});

test('denied status reads clear document and progress from the screen', async ({ page }) => {
  const { state } = await beginHealthyRun(page);
  await page.route('**/ingestions/current', route => route.fulfill({ status: 403, json: {} }));
  await expect(page.getByText('This document workflow is no longer available in the current workspace.')).toBeVisible();
  await expect(page.getByText('project-scope.pdf', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('progressbar')).toHaveCount(0);
  expect(state.ingestionStarts).toBe(1);
});

test('a timed-out read and two 503s back off, then recover with one read in flight', async ({ page }, testInfo) => {
  const { state, status } = await beginHealthyRun(page, { pausedClock: true });
  const probe = await page.evaluateHandle((status) => {
    const fetch = window.fetch.bind(window);
    const starts: number[] = [];
    let active = 0;
    let peak = 0;
    let timeoutAt = 0;
    let release = () => {};
    window.fetch = async (input, init) => {
      if (!String(input).endsWith('/ingestions/current')) return fetch(input, init);
      starts.push(Date.now());
      peak = Math.max(peak, ++active);
      try {
        if (starts.length === 1) {
          await new Promise<void>((_, reject) => init!.signal!.addEventListener('abort', () => {
            timeoutAt = Date.now();
            reject(init!.signal!.reason);
          }, { once: true }));
        }
        if (starts.length <= 3) return Response.json({}, { status: 503 });
        await new Promise<void>((resolve) => { release = resolve; });
        return Response.json({ ...status, stage: 'PERSISTING', progress: 80 });
      } finally {
        active--;
      }
    };
    return { starts, release: () => release(), metrics: () => ({ peak, timeoutAt, starts }) };
  }, status);
  await page.clock.fastForward(5_000);
  await expect.poll(() => probe.evaluate(p => p.starts.length)).toBe(1);
  await page.clock.runFor(15_000);
  const reconnect = page.getByRole('status').filter({ hasText: 'Reconnecting' });
  await expect(reconnect).toBeVisible();
  const staleSince = await page.evaluate(() => Date.now());
  for (const [delay, reads] of [[1_600, 2], [3_200, 3], [6_400, 4]]) {
    await page.clock.runFor(delay);
    await expect.poll(() => probe.evaluate(p => p.starts.length)).toBe(reads);
    await expect(reconnect).toBeVisible();
    await expect(page.locator('.wbs-proc-stage-label')).toHaveText('embedding');
    await expect(page.getByRole('progressbar')).toHaveAttribute('aria-valuenow', String(status.progress));
  }
  // Both triggers arrive while the fourth GET is held open.
  await page.getByRole('button', { name: 'Check now' }).click();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await probe.evaluate(p => p.release());
  await expect(page.locator('.wbs-proc-stage-label')).toHaveText('persisting');
  await expect(reconnect).toHaveCount(0);
  const { starts, timeoutAt, peak } = await probe.evaluate(p => p.metrics());
  expect(starts).toHaveLength(4);
  expect(timeoutAt - starts[0]).toBe(15_000);
  const delays = [starts[1] - timeoutAt, starts[2] - starts[1], starts[3] - starts[2]];
  expect(delays[0]).toBeGreaterThanOrEqual(800);
  expect(delays[1]).toBeGreaterThanOrEqual(delays[0]);
  expect(delays[2]).toBeGreaterThanOrEqual(delays[1]);
  expect(peak).toBe(1);
  expect(state.ingestionStarts).toBe(1);
  expect(state.summaryStarts).toBe(0);
  await testInfo.attach('simulated-recovery.json', { contentType: 'application/json', body: JSON.stringify({
    staleDisplayMs: await page.evaluate(() => Date.now()) - staleSince, peakConcurrentStatusGets: peak,
    ingestionPosts: state.ingestionStarts, retryDelaysMs: delays,
  }) });
});

test('an offline tab recovers the same run on reconnect', async ({ page, context }) => {
  const { state, status } = await beginHealthyRun(page);
  // Routed requests can bypass Chromium's offline emulation. Mirror the same
  // disconnect at the mocked endpoint while exercising real online/offline events.
  let offline = true;
  await page.route('**/ingestions/current', route => offline ? route.abort('internetdisconnected')
    : route.fulfill({ json: { ...status, stage: 'PERSISTING', progress: 80 } }));
  await context.setOffline(true);
  await expect(page.getByRole('status').filter({ hasText: 'Reconnecting' })).toBeVisible();
  await expect(page.getByText('project-scope.pdf', { exact: true })).toBeVisible();
  await expect(page.locator('.wbs-proc-stage-label')).toHaveText('embedding');
  offline = false;
  await context.setOffline(false);
  await expect(page.locator('.wbs-proc-stage-label')).toHaveText('persisting');
  await expect(page.getByRole('status').filter({ hasText: 'Reconnecting' })).toHaveCount(0);
  expect(state.ingestionStarts).toBe(1);
});

test('logout aborts the old read and ignores completion delivered afterwards', async ({ page }) => {
  const { state, status } = await beginHealthyRun(page);
  await page.route('**/auth/logout', route => route.fulfill({ status: 204 }));
  const delayed = await page.evaluateHandle((status) => {
    const fetch = window.fetch.bind(window);
    let signal: AbortSignal | null = null;
    let release = () => {};
    window.fetch = async (input, init) => {
      if (!String(input).endsWith('/ingestions/current')) return fetch(input, init);
      signal = init!.signal!;
      await new Promise<void>((resolve) => { release = resolve; });
      return Response.json({ ...status, status: 'COMPLETED', stage: 'COMPLETED', progress: 100 });
    };
    return { pending: () => !!signal, aborted: () => signal?.aborted, release: () => release() };
  }, status);
  await expect.poll(() => delayed.evaluate(p => p.pending())).toBe(true);
  await page.getByRole('button', { name: 'Open profile menu' }).click();
  await page.getByRole('menuitem', { name: 'Sign Out', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  expect(await delayed.evaluate(p => p.aborted())).toBe(true);
  await delayed.evaluate(p => p.release());
  await expect(page.getByRole('heading', { name: 'Document processed successfully' })).toHaveCount(0);
  await expect(page.getByText('project-scope.pdf', { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => Object.keys(sessionStorage))).toEqual([]);
  expect(state.ingestionStarts).toBe(1);
});

test('stores identifiers only and clears recovery context after completion navigation', async ({ page }) => {
  await setup(page, { documentFileName: `${'long-project-scope-'.repeat(12)}.pdf` });
  await startDocumentProcessing(page);
  await expect(page.getByRole('heading', { name: 'Document processed successfully' })).toBeVisible();

  const storedBeforeNavigation = await page.evaluate(() => Object.values(sessionStorage));
  expect(storedBeforeNavigation.join(' ')).not.toContain('long-project-scope');
  expect(storedBeforeNavigation.join(' ')).not.toContain('access_token');
  expect(storedBeforeNavigation.join(' ')).not.toContain('object_key');

  await page.getByRole('button', { name: 'Back to project' }).click();
  expect(await page.evaluate(() => Object.keys(sessionStorage))).toEqual([]);
});

