import { expect, test, type Page } from '@playwright/test';
import { setupDocumentWorkflow, ids } from './document-workflow-mocks';
import { createProjectAndOpenWbs } from './workflow-mocks';
import { mockAuthenticatedUser, VIEWER_PERMISSIONS } from './auth-mocks';
import type { ExternalSummaryStatus, WorkflowState } from '../src/services/workflowTypes';

async function openActiveIngestion(page: Page, viewer = false) {
  const context = await setupDocumentWorkflow(page, { listSaved: true, stage: 'INGESTING' });
  const { state } = context;
  if (viewer) await mockAuthenticatedUser(page, { role: 'VIEWER', permissions: VIEWER_PERMISSIONS });
  state.resume_screen = 'doc_processing';
  state.ingestion_job_id = '40000000-0000-4000-8000-000000000001';
  state.processing_run_id = '41000000-0000-4000-8000-000000000001';
  const reads = { terminal: 0 };
  await page.route('**/ingestions/current', route => {
    const completed = state.stage !== 'INGESTING';
    if (completed) reads.terminal++;
    return route.fulfill({ json: {
      document_id: ids.document, job_id: state.ingestion_job_id, processing_run_id: state.processing_run_id,
      status: completed ? 'COMPLETED' : 'IN_PROGRESS', stage: completed ? 'COMPLETED' : 'EMBEDDING',
      progress: completed ? 100 : 65, attempt_count: 1, maximum_attempts: 3, chunk_count: completed ? 10 : null,
    } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Open Project Scope', exact: true }).click();
  await page.getByRole('button', { name: 'Continue original-scope.csv', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.wbs-proc-stage-label')).toHaveText('embedding');
  function finish(checkpoint: Partial<WorkflowState> = {}) {
    Object.assign(state, { stage: 'INGESTED', resume_screen: 'checkpoint', allowed_actions: ['start_summary'] }, checkpoint);
  }
  return { ...context, reads, finish };
}

async function holdFirstCheckpoint(page: Page, state: WorkflowState) {
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const requests = { count: 0 };
  await page.route(`**/document-workflows/${ids.workflow}`, async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    requests.count++;
    if (requests.count === 1) await held;
    await route.fulfill({ json: state });
  });
  return { requests, release };
}

async function openDuplicate(page: Page) {
  await page.goto('/');
  await createProjectAndOpenWbs(page);
  await page.locator('input[type="file"]').first().setInputFiles({
    name: 'scope.csv', mimeType: 'text/csv', buffer: Buffer.from('Task,Description\n1,Synthetic scope\n'),
  });
  await page.getByRole('button', { name: 'Process Document', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  return dialog;
}

test('duplicate dialog contains keyboard focus, dismisses safely and restores focus', async ({ page }, testInfo) => {
  const { calls } = await setupDocumentWorkflow(page);
  const dialog = await openDuplicate(page);
  await expect(dialog).toHaveAccessibleName('This document already exists. Continue previous work?');
  await expect(dialog.getByRole('button', { name: 'Continue previous work', exact: true })).toBeFocused();
  for (let index = 0; index < 8; index += 1) {
    await page.keyboard.press('Tab');
    expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  }
  await page.screenshot({ path: testInfo.outputPath('duplicate-desktop.png') });
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await expect(page.getByRole('button', { name: 'Process Document', exact: true })).toBeFocused();
  expect(calls.uploadRequests).toBe(0);
});

test('multiple matches and long names fit a mobile dialog', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setupDocumentWorkflow(page);
  await page.route('**/document-workflows/resolve', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({
      disposition: 'MULTIPLE_MATCHES', upload_handle: null,
      candidates: [0, 1].map((index) => ({
        workflow_id: `21000000-0000-4000-8000-00000000000${index + 1}`,
        document_id: ids.document, project_id: ids.project,
        project_name: index ? 'Original delivery project' : 'Project Scope',
        file_name: index ? 'Saved-scope.csv' : `${'Detailed-project-requirements-'.repeat(5)}.pdf`,
        stage: index ? 'FAILED' : 'SUMMARY_REVIEW',
        updated_at: '2026-10-28T10:00:00Z', requires_project_switch: Boolean(index),
      })),
    }),
  }));
  const dialog = await openDuplicate(page);
  await expect(dialog.getByRole('radio')).toHaveCount(2);
  await dialog.getByRole('radio').nth(1).check();
  await expect(dialog.getByRole('radio').nth(1)).toBeChecked();
  await expect(dialog.getByText('Continuing opens the original project.')).toBeVisible();
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  const bounds = await dialog.boundingBox();
  expect(bounds!.y).toBeGreaterThanOrEqual(10);
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(834);
  await page.screenshot({ path: testInfo.outputPath('duplicate-mobile.png') });
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).not.toBeVisible();
});

test('an in-flight continuation cannot be dismissed', async ({ page }) => {
  const { calls } = await setupDocumentWorkflow(page);
  const dialog = await openDuplicate(page);
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`**/document-workflows/${ids.workflow}`, async (route) => {
    await held;
    await route.fallback();
  });
  await dialog.getByRole('button', { name: 'Continue previous work', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Close dialog' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  release();
  await expect(page.getByRole('heading', { name: 'AI WBS Builder' })).toBeVisible();
  expect(calls.uploadRequests).toBe(0);
});

test('processing success has a focused next action and returns to saved work', async ({ page }, testInfo) => {
  const { state, legacy } = await setupDocumentWorkflow(page, { listSaved: true, stage: 'INGESTED' });
  state.allowed_actions = ['start_summary'];
  await page.goto('/');
  await page.getByRole('button', { name: 'Open Project Scope', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Continue previous work', exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('saved-work-desktop.png'), fullPage: true });
  await page.getByRole('button', { name: 'Continue original-scope.csv', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Document processed successfully' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Generate summary', exact: true })).toBeFocused();
  await expect(dialog.getByRole('list', { name: 'Workflow progress' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('success-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: testInfo.outputPath('success-mobile.png') });
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('heading', { name: 'Continue previous work', exact: true })).toBeVisible();
  expect(legacy.summaryStarts).toBe(0);
});

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`live completion makes the summary action usable on a ${viewport.width}px viewport`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    const { state, reads, legacy, finish } = await openActiveIngestion(page);
    const { requests, release } = await holdFirstCheckpoint(page, state);
    await page.evaluate(() => {
      const observer = new MutationObserver(() => {
        const button = [...document.querySelectorAll('dialog[open] button')].find(element =>
          element.textContent?.trim() === 'Generate summary' && element.getClientRects().length > 0);
        if (!button) return;
        performance.mark('summary-action-visible');
        observer.disconnect();
      });
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open'] });
    });

    finish();
    try {
      await expect(page.getByRole('status').filter({ hasText: 'Preparing summary options' })).toBeVisible();
      await expect(page.getByText('original-scope.csv', { exact: true })).toBeVisible();
      await expect.poll(() => requests.count).toBe(1);
      await expect(page.getByRole('button', { name: 'Generate summary', exact: true })).toHaveCount(0);
      await page.evaluate(() => {
        for (let repeat = 0; repeat < 3; repeat++) {
          window.dispatchEvent(new Event('focus'));
          window.dispatchEvent(new Event('online'));
          document.dispatchEvent(new Event('visibilitychange'));
        }
      });
    } finally {
      release();
    }

    const dialog = page.getByRole('dialog', { name: 'Document processed successfully' });
    const generate = dialog.getByRole('button', { name: 'Generate summary', exact: true });
    await expect(generate).toBeEnabled();
    await expect(generate).toBeInViewport();
    await expect(generate).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(dialog.getByRole('button', { name: 'Back to project' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(generate).toBeFocused();
    expect(reads.terminal).toBe(1);
    expect(requests.count).toBe(1);
    expect(legacy.summaryStarts).toBe(0);

    const timing = await page.evaluate(workflowId => {
      const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
      const terminal = resources.filter(entry => entry.name.endsWith('/ingestions/current')).at(-1)!;
      const checkpoint = resources.filter(entry => entry.name.endsWith(`/document-workflows/${workflowId}`)).at(-1)!;
      const action = performance.getEntriesByName('summary-action-visible', 'mark')[0];
      return {
        terminalToActionMs: action.startTime - terminal.responseEnd,
        checkpointGetMs: checkpoint.duration,
        checkpointToActionMs: action.startTime - checkpoint.responseEnd,
      };
    }, ids.workflow);
    expect(timing.terminalToActionMs).toBeGreaterThanOrEqual(timing.checkpointGetMs);
    await testInfo.attach('completion-handoff-timing', { contentType: 'application/json', body: JSON.stringify(timing) });
  });
}

test('refresh during the completion lookup restores the same checkpoint', async ({ page }) => {
  const { state, legacy, finish } = await openActiveIngestion(page);
  const { requests, release } = await holdFirstCheckpoint(page, state);
  const isCheckpoint = (url: string) => url.endsWith(`/document-workflows/${ids.workflow}`);
  let completedReads = 0;
  page.on('requestfinished', request => {
    if (request.method() === 'GET' && isCheckpoint(request.url())) completedReads++;
  });
  finish();
  try {
    await expect(page.getByText(/Preparing summary options/)).toBeVisible();
    await expect.poll(() => requests.count).toBe(1);
    await page.reload();
    await expect(page.getByRole('button', { name: 'Generate summary', exact: true })).toBeFocused();
    // Recovery must finish while the original response is still held. Strict Mode can
    // start and cancel an extra restore request, so count completed reads here.
    await expect.poll(() => completedReads).toBe(1);
  } finally {
    release();
  }
  await expect(page.getByText('original-scope.csv', { exact: true })).toBeVisible();
  const newPageIngestionReads = await page.evaluate(() => performance.getEntriesByType('resource')
    .filter(entry => entry.name.endsWith('/ingestions/current')).length);
  expect(newPageIngestionReads).toBe(0);
  expect(legacy.ingestionStarts).toBe(0);
  expect(legacy.summaryStarts).toBe(0);
});

test('completed ingestion opens the read-only checkpoint when summary permission is absent', async ({ page }) => {
  const { calls, legacy, finish } = await openActiveIngestion(page, true);
  finish({ allowed_actions: [] });
  const dialog = page.getByRole('dialog', { name: 'Document processed successfully' });
  await expect(dialog.getByText('original-scope.csv', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Back to project' })).toBeFocused();
  await expect(dialog.getByRole('button', { name: 'Generate summary' })).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('region', { name: 'Project details' })).toBeVisible();
  expect(calls.reads).toBe(2);
  expect(legacy.summaryStarts).toBe(0);
});

test('completed ingestion opens an existing summary request at its reported progress', async ({ page }) => {
  const { calls, legacy, finish } = await openActiveIngestion(page);
  const request: ExternalSummaryStatus = {
    execution_backend: 'external_summary', request_id: '92000000-0000-4000-8000-000000000001',
    job_id: '93000000-0000-4000-8000-000000000001', document_id: ids.document, workflow_id: ids.workflow,
    job_type: 'DOCUMENT_SUMMERIZATION', submission_state: 'ACKNOWLEDGED', binding_state: 'VERIFIED',
    status: 'IN_PROGRESS', provider_status: 'RUNNING', progress: 35, current_step: 'SUMMARY:GENERATE',
    attempt_count: 1, updated_at: '2026-10-28T10:34:34Z', result_state: 'NOT_READY',
    summary_id: null, summary_revision: null, error_code: null, error_message: null, can_retry: false, can_cancel: false,
  };
  await page.route(`**/summary/requests/${request.request_id}?workflow_id=${ids.workflow}`, route => route.fulfill({ json: request }));
  finish({ stage: 'SUMMARIZING', allowed_actions: [], external_summary: request });
  await expect(page.getByRole('heading', { name: 'Summary progress', exact: true })).toBeFocused();
  await expect(page.getByRole('progressbar', { name: 'Summary generation progress' })).toHaveAttribute('aria-valuenow', '35');
  await expect(page.getByText('original-scope.csv', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Generate summary', exact: true })).toHaveCount(0);
  expect(calls.reads).toBe(2);
  expect(legacy.summaryStarts).toBe(0);
});

for (const initialCompletion of [true, false]) {
  test(`confirmed completion from ${initialCompletion ? 'the initial snapshot' : 'a poll'} starts one cancellable checkpoint read`, async ({ page }) => {
    const { state, legacy } = await setupDocumentWorkflow(page, { listSaved: true, stage: 'INGESTING' });
    state.resume_screen = 'doc_processing';
    state.ingestion_job_id = '40000000-0000-4000-8000-000000000001';
    state.processing_run_id = '41000000-0000-4000-8000-000000000001';
    let completed = initialCompletion;
    let checkpoints = 0;
    let reads = 0;
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/ingestions/current', route => {
      reads++;
      return route.fulfill({ json: {
        document_id: ids.document, job_id: state.ingestion_job_id, processing_run_id: state.processing_run_id,
        status: completed ? 'COMPLETED' : 'IN_PROGRESS', stage: completed ? 'COMPLETED' : 'ACTIVATING',
        progress: 100, attempt_count: 1, maximum_attempts: 3, chunk_count: 10,
      } });
    });
    await page.route(`**/document-workflows/${ids.workflow}`, async route => {
      // The first workflow GET opens the saved processing session.
      if (!reads) return route.fallback();
      checkpoints++;
      if (checkpoints === 1) {
        await held;
        if (!initialCompletion) return route.fulfill({ status: 503, json: {} });
      }
      return route.fulfill({ json: { ...state, stage: 'INGESTED', resume_screen: 'checkpoint', allowed_actions: ['start_summary'] } });
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Open Project Scope', exact: true }).click();
    await page.getByRole('button', { name: 'Continue original-scope.csv', exact: true }).click();
    if (!initialCompletion) {
      await expect(page.locator('.wbs-proc-stage-label')).toHaveText('activating');
      await expect(page.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
      expect(checkpoints).toBe(0);
      completed = true;
    }
    await expect(page.getByText('Document processed. Preparing summary options…')).toBeVisible();
    await expect(page.getByText('original-scope.csv', { exact: true })).toBeVisible();
    await expect.poll(() => checkpoints).toBe(1);
    const terminalReads = reads;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    if (initialCompletion) {
      const aborted = page.waitForEvent('requestfailed', req => req.url().endsWith(`/document-workflows/${ids.workflow}`));
      await page.getByRole('button', { name: 'Back to project' }).click();
      await expect(page.getByRole('region', { name: 'Project details' })).toBeVisible();
      release();
      await aborted;
      await expect(page.getByRole('region', { name: 'Project details' })).toBeVisible();
      await expect(page.getByRole('dialog', { name: 'Document processed successfully' })).toHaveCount(0);
      expect(checkpoints).toBe(1);
    } else {
      release();
      const retry = page.getByRole('button', { name: 'Check next step', exact: true });
      await expect(retry).toBeVisible();
      await expect(page.getByText('original-scope.csv', { exact: true })).toBeVisible();
      expect(checkpoints).toBe(1);
      await retry.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('button', { name: 'Generate summary', exact: true })).toBeFocused();
      expect(checkpoints).toBe(2);
    }
    expect(reads).toBe(terminalReads);
    expect(legacy.summaryStarts).toBe(0);
  });
}

test('completion requires confirmation for a replacement run and focuses the viewer’s project action', async ({ page }) => {
  const { state, calls, legacy } = await setupDocumentWorkflow(page, { listSaved: true, stage: 'INGESTING' });
  await mockAuthenticatedUser(page, { role: 'VIEWER', permissions: VIEWER_PERMISSIONS });
  const firstRun = '41000000-0000-4000-8000-000000000001';
  state.resume_screen = 'doc_processing';
  state.ingestion_job_id = '40000000-0000-4000-8000-000000000001';
  state.processing_run_id = firstRun;
  await page.route('**/ingestions/current', route => {
    state.stage = 'INGESTED';
    state.resume_screen = 'checkpoint';
    state.processing_run_id = '41000000-0000-4000-8000-000000000002';
    state.allowed_actions = ['start_summary'];
    return route.fulfill({ json: { document_id: ids.document, job_id: state.ingestion_job_id,
      processing_run_id: firstRun, status: 'COMPLETED', stage: 'COMPLETED',
      progress: 100, attempt_count: 1, maximum_attempts: 3, chunk_count: 10 } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Open Project Scope', exact: true }).click();
  await page.getByRole('button', { name: 'Continue original-scope.csv', exact: true }).click();
  const open = page.getByRole('button', { name: 'Open current workflow' });
  await expect(open).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  state.processing_run_id = '41000000-0000-4000-8000-000000000003';
  await open.click();
  await expect.poll(() => calls.reads).toBe(3);
  await open.click();
  const dialog = page.getByRole('dialog', { name: 'Document processed successfully' });
  await expect(dialog.getByRole('button', { name: 'Back to project' })).toBeFocused();
  await expect(dialog.getByRole('button', { name: 'Generate summary' })).toHaveCount(0);
  await expect(dialog.getByText('original-scope.csv')).toBeVisible();
  expect(calls.reads).toBe(4);
  expect(legacy.summaryStarts).toBe(0);
  await dialog.getByRole('button', { name: 'Back to project' }).click();
  await expect(page.getByRole('region', { name: 'Project details' })).toBeVisible();
});

test('saved checkpoint presents progress and mobile actions without starting jobs', async ({ page }, testInfo) => {
  const { state, legacy } = await setupDocumentWorkflow(page, { listSaved: true, stage: 'DOCUMENT_READY' });
  state.allowed_actions = ['start_ingestion'];
  state.source_requires_processing = true;
  await page.goto('/');
  await page.getByRole('button', { name: 'Open Project Scope', exact: true }).click();
  await page.getByRole('button', { name: 'Continue original-scope.csv', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Continue saved work', exact: true })).toBeVisible();
  await expect(page.getByText(/processing needs to be refreshed/)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('checkpoint-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('button', { name: 'Start document processing', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('checkpoint-mobile.png'), fullPage: true });
  expect(legacy.ingestionStarts).toBe(0);
});
