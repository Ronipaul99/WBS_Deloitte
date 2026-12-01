import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, FileText, RefreshCw } from 'lucide-react';
import { useAuth } from '../auth/authContext';
import { PERMISSIONS } from '../auth/permissions';
import { getSummaryRequestStatus, retrySummaryRequest, validateSummaryStatus, getSummary, assertImportedWorkflowSummary, canOpenSavedSummary } from '../services/summariesApi';
import { getWorkflow } from '../services/documentWorkflowsApi';
import { sessionFromState } from '../services/workflowApi';
import { pollResource } from '../services/polling';
import { SummaryTiming } from '../services/summaryTiming';
import type { ExternalSummaryStatus, ExternalSummarySubmission, WorkflowState, WorkflowSession } from '../services/workflowTypes';
import '../components/WorkflowSurfaces.css';

interface Props {
  tenantId: string;
  state: WorkflowState;
  initial: ExternalSummaryStatus | ExternalSummarySubmission;
  timing?: SummaryTiming;
  onBack: () => void;
  onResumed: (session: WorkflowSession) => void;
}

const phaseLabels = {
  saved: 'Request saved. Waiting for acknowledgement',
  acknowledged: 'Request acknowledged. Waiting for job visibility',
  queued: 'Waiting for summary worker',
  running: 'Generating summary',
  inconsistent: 'Waiting for consistent completion',
  saving: 'Generation complete. Saving summary',
  imported: 'Opening saved summary',
  unknown: 'Submission outcome unknown',
  rejected: 'Summary submission rejected',
  failed: 'Summary failed',
  cancelled: 'Summary cancelled',
  invalid: 'Summary result could not be validated',
  stale: 'Source or configuration changed',
  unavailable: 'Status unavailable',
  missing: 'Summary job did not appear',
};

function summaryPhase(reported: Props['initial']): keyof typeof phaseLabels {
  const value = 'binding_state' in reported ? reported : null;
  if (value?.binding_state === 'STALE' || value?.result_state === 'STALE') return 'stale';
  if (value?.error_code === 'SUMMARY_JOB_VISIBILITY_EXPIRED') return 'missing';
  if (reported.submission_state === 'SUBMISSION_UNKNOWN') return 'unknown';
  if (reported.submission_state === 'REJECTED') return 'rejected';
  if (reported.status === 'FAILED') return 'failed';
  if (reported.status === 'CANCELLED') return 'cancelled';
  // The server also marks unavailable job metadata INVALID, with a separate reason code.
  if (value?.result_state === 'INVALID'
    && (/^SUMMARY_(IMPORT|RESULT)_/.test(value.error_code ?? '') || reported.status !== 'UNAVAILABLE')) return 'invalid';
  if (reported.status === 'UNAVAILABLE' || value?.binding_state === 'UNAVAILABLE') return 'unavailable';
  if (value?.binding_state === 'WAITING_FOR_JOB') return 'acknowledged';
  if (value?.binding_state !== 'VERIFIED') return 'saved';
  if (value.result_state === 'IMPORTED') return 'imported';
  if (value.result_state === 'IMPORT_PENDING') return 'saving';
  if (value.provider_status?.toUpperCase() === 'COMPLETED' && value.progress < 100) return 'inconsistent';
  return value.status === 'QUEUED' ? 'queued' : 'running';
}

const terminalPhases = new Set<keyof typeof phaseLabels>([
  'unknown', 'rejected', 'failed', 'cancelled', 'invalid', 'stale', 'unavailable', 'missing', 'imported',
]);

function initialStatus(initial: Props['initial'], state: WorkflowState) {
  if (!('binding_state' in initial)) return null;
  try { return validateSummaryStatus(initial, state.document_id, state.workflow_id, initial.request_id); }
  catch { return null; }
}

function recordStatus(timing: SummaryTiming, value: ExternalSummaryStatus) {
  if (value.binding_state !== 'VERIFIED') return;
  const phase = summaryPhase(value);
  if (phase === 'queued') timing.record('verified-queue');
  if (phase === 'running') timing.record('running');
  if (phase === 'saving') timing.record('import-pending');
  if (phase === 'imported') timing.record('imported');
}

export default function ExternalSummaryProgress({ tenantId, state, initial, timing: submissionTiming, onBack, onResumed }: Props) {
  const { can } = useAuth();
  const canRead = can(PERMISSIONS.SUMMARY_READ) && can(PERMISSIONS.JOB_READ);
  const [lastRead, setLastRead] = useState(() => ({ value: initialStatus(initial, state), observedAt: Date.now() }));
  const view = lastRead.value;
  const [observation, setObservation] = useState<'watching' | 'reconnecting' | 'unavailable' | 'access-failure' | 'stopped'>('watching');
  const [check, setCheck] = useState(0);
  const [checking, setChecking] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState('');
  const [refreshEvents] = useState(() => new EventTarget());
  const [timing] = useState(() => submissionTiming?.requestId === initial.request_id
    ? submissionTiming : new SummaryTiming());
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const knownJob = useRef(view?.binding_state === 'VERIFIED' ? view.job_id : null);
  const observer = useRef<AbortController | null>(null);
  const retryRequest = useRef<AbortController | null>(null);
  const needsLookup = useRef(false);
  const resumeWorkflow = useEffectEvent(onResumed);

  useLayoutEffect(() => () => {
    observer.current?.abort();
    retryRequest.current?.abort();
  }, []);
  const finished = observation === 'stopped' || observation === 'access-failure';
  useEffect(() => {
    if (!canRead || finished) return;
    const update = () => {
      if (!document.hidden) setElapsedSeconds(Math.floor((performance.now() - timing.startedAt) / 1000));
    };
    update();
    const tick = window.setInterval(update, 1000);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearInterval(tick);
      document.removeEventListener('visibilitychange', update);
    };
  }, [canRead, finished, timing]);

  useEffect(() => {
    if (!canRead) return;
    const controller = new AbortController();
    observer.current = controller;
    timing.bindRequest(initial.request_id);
    const confirmed = initialStatus(initial, state);
    if (confirmed) recordStatus(timing, confirmed);
    const wake = () => {
      if (!document.hidden) refreshEvents.dispatchEvent(new Event('refresh'));
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    window.addEventListener('focus', wake);
    const readCheckpoint = async (signal: AbortSignal) => {
      const fresh = await getWorkflow(tenantId, state.workflow_id, signal);
      if (fresh.document_id !== state.document_id || fresh.project_id !== state.project_id
        || fresh.processing_run_id !== state.processing_run_id || !fresh.external_summary) {
        throw new Error('The saved summary workflow identity changed.');
      }
      validateSummaryStatus(fresh.external_summary, state.document_id, state.workflow_id, initial.request_id, knownJob.current);
      return fresh;
    };
    void pollResource({
      signal: controller.signal,
      initialIntervalMs: 2_000,
      maxIntervalMs: 5_000,
      request: async (signal) => {
        if (needsLookup.current) {
          await readCheckpoint(signal);
          signal.throwIfAborted();
          needsLookup.current = false;
        }
        return getSummaryRequestStatus(tenantId, state.document_id, initial.request_id, state.workflow_id, signal, knownJob.current);
      },
      observation: {
        accepts: (next) => next.request_id === initial.request_id,
        scheduling: { events: refreshEvents, paused: () => document.hidden || !navigator.onLine },
        onState: (latest) => {
          if (latest.phase === 'reconnecting') {
            setObservation('reconnecting');
            setChecking(false);
          }
          if (latest.phase === 'access-failure') setObservation('access-failure');
          if (latest.phase === 'lookup-required') needsLookup.current = true;
          if (latest.phase === 'observing' || latest.phase === 'terminal') {
            const next = latest.last.value;
            if (next.binding_state === 'VERIFIED') knownJob.current = next.job_id;
            recordStatus(timing, next);
            setLastRead(latest.last);
            setObservation('watching');
            setChecking(false);
          }
        },
      },
      isTerminal: (next) => terminalPhases.has(summaryPhase(next)),
    }).then(async (next) => {
      if (controller.signal.aborted) return;
      if (summaryPhase(next) === 'imported') {
        const fresh = await readCheckpoint(controller.signal);
        if (fresh.external_summary?.result_state !== 'IMPORTED'
          || fresh.summary_id !== next.summary_id || fresh.summary_revision !== next.summary_revision) throw new Error('Imported workflow identity changed.');
        const session = await sessionFromState(tenantId, fresh, controller.signal);
        if (!canOpenSavedSummary(fresh)) {
          if (!controller.signal.aborted) resumeWorkflow(session);
          return;
        }
        const summary = await getSummary(tenantId, state.document_id, controller.signal);
        assertImportedWorkflowSummary(summary, fresh, {
          tenantId, workflowId: state.workflow_id, projectId: state.project_id, documentId: state.document_id, expected: next,
        });
        if (!controller.signal.aborted) {
          timing.record('review-data-ready');
          resumeWorkflow({ ...session, summaryReview: { summary, timing } });
        }
      } else setObservation('stopped');
    })
      .catch(() => {
        if (controller.signal.aborted) return;
        setObservation(previous => previous === 'access-failure' ? previous : 'unavailable');
        setChecking(false);
      });
    return () => {
      controller.abort();
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
      window.removeEventListener('focus', wake);
    };
  }, [canRead, check, initial, refreshEvents, state, tenantId, timing]);

  if (!canRead || observation === 'access-failure') return <section className="workflow-checkpoint">
    <button type="button" className="workflow-back" onClick={onBack}><ArrowLeft size={15} aria-hidden="true" />Back to project</button>
    <p className="workflow-alert" role="alert">Summary and job read permissions are required to check status.</p>
  </section>;
  const phase = view ? summaryPhase(view) : 'binding_state' in initial ? 'unavailable' : summaryPhase(initial);
  const heading = phaseLabels[phase];
  const staleRead = observation === 'reconnecting' || observation === 'unavailable';
  const showRetry = view?.can_retry === true && can(PERMISSIONS.SUMMARY_UPDATE);
  const verified = view?.binding_state === 'VERIFIED';
  const status = observation === 'reconnecting' ? 'Status read unavailable. Reconnecting to the saved request.'
    : observation === 'unavailable' ? 'Status read unavailable. Showing the last known update.' : heading;
  const retry = async () => {
    if (!showRetry || staleRead || retryRequest.current) return;
    const controller = new AbortController();
    retryRequest.current = controller;
    observer.current?.abort();
    setRetrying(true);
    setRetryError('');
    try {
      const next = await retrySummaryRequest(tenantId, state.document_id, initial.request_id, state.workflow_id, controller.signal);
      if (controller.signal.aborted) return;
      if (next.binding_state === 'VERIFIED') knownJob.current = next.job_id;
      recordStatus(timing, next);
      setLastRead({ value: next, observedAt: Date.now() });
      setObservation('watching');
    } catch {
      if (!controller.signal.aborted) {
        setRetryError('Retry could not be confirmed. Checking the saved request.');
        setObservation('unavailable');
      }
    } finally {
      retryRequest.current = null;
      if (!controller.signal.aborted) {
        setRetrying(false);
        setCheck((value) => value + 1);
      }
    }
  };
  return <section className="workflow-checkpoint" aria-labelledby="external-summary-title">
    <button type="button" className="workflow-back" onClick={onBack}><ArrowLeft size={15} aria-hidden="true" />Back to project</button>
    <header className="workflow-checkpoint-header"><div>
      <p className="workflow-eyebrow">Document workflow · Summary</p>
      <h1 id="external-summary-title">Summary progress</h1>
      <p className="workflow-description">Your request is saved. Leaving this page stops status checks, not generation.</p>
    </div></header>
    <div className="workflow-panel">
      <div className="workflow-document"><span className="workflow-file-icon"><FileText size={23} aria-hidden="true" /></span>
        <div className="workflow-document-copy"><strong className="workflow-file-title">{state.document.file_name}</strong>
          <p className="workflow-meta">{state.project.name}</p></div></div>
      <div className="workflow-next summary-progress-content">
        <p className="workflow-eyebrow">{staleRead ? 'Last known status' : 'Saved request'}</p>
        <h2>{heading}</h2>
        <p role="status" aria-live="polite" aria-atomic="true">{status}</p>
        <p>Elapsed this session <time>{Math.floor(elapsedSeconds / 60)}m {elapsedSeconds % 60}s</time></p>
        {staleRead && <p>Last observed at <time dateTime={new Date(lastRead.observedAt).toISOString()}>
          {new Date(lastRead.observedAt).toLocaleString()}
        </time></p>}
        {verified && <>
          <div className="summary-progress-label"><span>{staleRead ? 'Last reported progress' : 'Reported progress'}</span><strong>{view.progress}%</strong></div>
          <div className="summary-progress-track" role="progressbar" aria-label="Summary generation progress"
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={view.progress} aria-valuetext={`${view.progress}%${staleRead ? ', last known' : ''}`}>
            <span style={{ width: `${view.progress}%` }} /></div>
          <p className="summary-current-step">Current step: <strong>{view.current_step ?? 'Not reported'}</strong></p>
        </>}
        {phase === 'saving' && <div className="workflow-notice"><p>Result import is pending. Review opens once the summary is saved.</p></div>}
        {phase === 'running' && view?.progress === 100 && <div className="workflow-notice"><p>The service still reports running. 100% progress alone does not confirm completion.</p></div>}
        {view?.error_code && <p className="workflow-alert" role="alert">{view.error_message ?? 'This request needs attention in its saved workflow.'} ({view.error_code})</p>}
        {retryError && <p className="workflow-alert" role="alert">{retryError}</p>}
        {staleRead && <p className="workflow-notice">Check status to read this same request again. No new summary will be submitted.</p>}
        <dl className="summary-progress-details">
          <div><dt>Request ID</dt><dd>{initial.request_id}</dd></div>
          <div><dt>Submission</dt><dd>{view?.submission_state ?? initial.submission_state}</dd></div>
          <div><dt>Binding</dt><dd>{view?.binding_state ?? 'Not verified'}</dd></div>
          {(view?.job_id ?? initial.job_id) && <><div><dt>Job ID {verified ? '' : '(not verified)'}</dt><dd>{view?.job_id ?? initial.job_id}</dd></div>
            <div><dt>Job type</dt><dd>DOCUMENT_SUMMERIZATION</dd></div></>}
          {verified && <><div><dt>Application status</dt><dd>{view.status}</dd></div>
            <div><dt>Service status</dt><dd>{view.provider_status ?? 'Not reported'}</dd></div>
            <div><dt>Attempts reported</dt><dd>{view.attempt_count}</dd></div></>}
          {view && <div><dt>Last update</dt><dd><time dateTime={view.updated_at}>{new Date(view.updated_at).toLocaleString()}</time></dd></div>}
        </dl>
      </div>
      <footer className="workflow-panel-footer">
        <div className="workflow-actions">
          <button type="button" className="workflow-button workflow-button-secondary" disabled={retrying || checking || observation === 'watching'}
            onClick={() => {
              setRetryError('');
              if (observation === 'reconnecting') refreshEvents.dispatchEvent(new Event('refresh'));
              else { setChecking(true); setCheck((value) => value + 1); }
            }}>
            <RefreshCw size={14} aria-hidden="true" />{checking || observation === 'watching' ? 'Checking status…' : 'Check status'}
          </button>
          {showRetry && <button type="button" className="workflow-button workflow-button-primary"
            disabled={retrying || staleRead} onClick={() => void retry()}>
            <RefreshCw size={14} aria-hidden="true" />{retrying ? 'Retrying summary generation…' : 'Retry summary generation'}
          </button>}
        </div>
      </footer>
    </div>
  </section>;
}
