import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import {
  Check,
  Loader2,
  AlertTriangle,
  FileText,
  FileSpreadsheet,
  ArrowLeft,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { ApiError } from '../services/apiClient';
import { getCurrentIngestion } from '../services/ingestionApi';
import { pollResource } from '../services/polling';
import {
  isSupportedIngestionState,
  presentIngestionStatus,
} from '../services/workflowPresentation';
import type {
  DocumentResponse,
  IngestionStatusResponse,
  StepStatus,
  TemplateResponse,
} from '../services/workflowTypes';
import './ProcessingProjectDocumentScreen.css';

type RunIdentity = { jobId: string; runId: string };
type ContinueWorkflow = (signal: AbortSignal, replacement?: RunIdentity) =>
  Promise<'opened' | 'unavailable' | RunIdentity>;

interface ProcessingProjectDocumentScreenProps {
  tenantId: string;
  jobId: string;
  processingRunId: string;
  document: DocumentResponse;
  template: TemplateResponse | null;
  initialStatus: IngestionStatusResponse;
  onBack: (completed: boolean) => void;
  onContinue?: ContinueWorkflow;
  onOpenCurrent: (current: IngestionStatusResponse, signal: AbortSignal) => Promise<boolean>;
}

function CompletionNotice({ onContinue }: { onContinue: ContinueWorkflow }) {
  const [phase, setPhase] = useState<'resolving' | 'resolved' | 'failed' | 'replaced' | 'denied'>('resolving');
  const [replacement, setReplacement] = useState<RunIdentity>();
  const readCheckpoint = useEffectEvent(onContinue);
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);

  useEffect(() => {
    if (phase !== 'resolving') return;
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    // Strict Mode replays mount effects. Start only if this mount survives cleanup.
    queueMicrotask(async () => {
      if (signal.aborted) return;
      try {
        const result = await readCheckpoint(signal, replacement);
        if (signal.aborted) return;
        if (typeof result === 'object') {
          setReplacement(result);
          setPhase('replaced');
        } else {
          setPhase(result === 'opened' ? 'resolved' : 'failed');
        }
      } catch (reason) {
        if (!signal.aborted) setPhase(reason instanceof ApiError && [403, 404].includes(reason.status)
          ? 'denied' : 'failed');
      }
    });
    return () => {
      controller.abort();
      pending.current = null;
    };
  }, [phase, replacement]);

  return <>
    <p className="wbs-proc-subtitle" role="status">
      {phase === 'resolving' && 'Document processed. Preparing summary options…'}
      {phase === 'failed' && 'Document processed. The next step could not be loaded.'}
      {phase === 'denied' && 'Document processed. This workflow is no longer available in this workspace.'}
      {phase === 'replaced' && 'A newer processing run is available for this document.'}
      {phase === 'resolved' && 'Next step ready.'}
    </p>
    {phase === 'failed' && <button type="button" className="wbs-proc-back-btn" onClick={() => setPhase('resolving')}>
      <RefreshCw size={14} /> Check next step
    </button>}
    {phase === 'replaced' && <button type="button" className="wbs-proc-back-btn" onClick={() => setPhase('resolving')}>
      Open current workflow
    </button>}
  </>;
}

function safeConnectionMessage(reason: unknown): string {
  if (reason instanceof ApiError) {
    if (reason.status === 401) return 'Your session expired. Sign in again to check processing status.';
    if (reason.status === 403 || reason.status === 404) {
      return 'This document workflow is no longer available in the current workspace.';
    }
  }
  return 'The latest processing status is temporarily unavailable. Your ingestion has not been restarted.';
}

function supported(value: IngestionStatusResponse, documentId: string) {
  return value?.document_id === documentId && typeof value.job_id === 'string' && !!value.job_id
    && typeof value.processing_run_id === 'string' && !!value.processing_run_id
    && Number.isInteger(value.progress) && value.progress >= 0 && value.progress <= 100
    && Number.isInteger(value.attempt_count) && value.attempt_count >= 0
    && Number.isInteger(value.maximum_attempts) && value.maximum_attempts > 0
    && (value.status === 'CANCELLED' || (isSupportedIngestionState(value.status, value.stage)
      && (value.status === 'COMPLETED') === (value.stage === 'COMPLETED')
      && (value.status === 'FAILED') === (value.stage === 'FAILED')));
}

function terminal(value: IngestionStatusResponse) {
  return ['COMPLETED', 'FAILED', 'CANCELLED'].includes(value.status);
}

class ReplacedRun extends Error {
  constructor(readonly current: IngestionStatusResponse) {
    super('A newer processing run is available for this document.');
  }
}

// The worker keeps a job-wide high-water mark across retries. Use the confirmed
// stage milestone on later attempts so an old percentage cannot leak through.
const retryMilestones: Record<string, number> = {
  QUEUED: 0, SCANNING: 10, EXTRACTING: 30, CHUNKING: 50, EMBEDDING: 65, PERSISTING: 80, ACTIVATING: 95,
};

function attemptSnapshot(next: IngestionStatusResponse, previous: IngestionStatusResponse | null) {
  const earlier = previous?.attempt_count === next.attempt_count ? previous.progress : 0;
  let progress = next.progress;
  if (next.attempt_count > 1 && !terminal(next)) {
    progress = next.stage === 'RETRY_WAIT' ? earlier : Math.min(progress, retryMilestones[next.stage]);
  }
  return { ...next, progress: Math.max(earlier, progress) };
}

export default function ProcessingProjectDocumentScreen({
  tenantId,
  jobId,
  processingRunId,
  document,
  template,
  initialStatus,
  onBack,
  onContinue,
  onOpenCurrent,
}: ProcessingProjectDocumentScreenProps) {
  const scopeValid = document.tenant_id === tenantId && (!template || template.tenant_id === tenantId);
  const [snapshot, setSnapshot] = useState(() => scopeValid && supported(initialStatus, document.id)
    && initialStatus.job_id === jobId && initialStatus.processing_run_id === processingRunId
    ? attemptSnapshot(initialStatus, null) : null);
  const [connectionError, setConnectionError] = useState<Error | null>(null);
  const [connection, setConnection] = useState<'watching' | 'reconnecting' | 'restored'>('watching');
  const [refreshEvents] = useState(() => new EventTarget());
  const openController = useRef<AbortController | null>(null);
  const [opening, setOpening] = useState(false);
  const [openFailed, setOpenFailed] = useState(false);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const data = snapshot && presentIngestionStatus(snapshot, document, template);
  const finished = snapshot !== null && terminal(snapshot);

  useEffect(() => {
    headingRef.current?.focus();
    return () => openController.current?.abort();
  }, []);

  useEffect(() => {
    if (!scopeValid || finished) return;
    const controller = new AbortController();
    const page = window.document;
    const wake = () => {
      if (!page.hidden) refreshEvents.dispatchEvent(new Event('refresh'));
    };
    page.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    window.addEventListener('focus', wake);
    void pollResource({
      signal: controller.signal,
      request: async (signal) => {
        const value = await getCurrentIngestion(tenantId, document.id, signal);
        if (supported(value, document.id) && (value.job_id !== jobId || value.processing_run_id !== processingRunId)) {
          throw new ReplacedRun(value);
        }
        return value;
      },
      observation: {
        accepts: (value) => supported(value, document.id) && value.job_id === jobId && value.processing_run_id === processingRunId,
        scheduling: { events: refreshEvents, paused: () => page.hidden },
        onState: (state) => {
          if (state.phase === 'reconnecting') setConnection('reconnecting');
          if (state.phase === 'observing' || state.phase === 'terminal') {
            setConnection((previous) => previous === 'reconnecting' ? 'restored' : previous);
            setSnapshot((previous) => attemptSnapshot(state.last.value, previous));
          }
        },
      },
      isTerminal: terminal,
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setSnapshot(null);
      setConnectionError(error instanceof Error ? error : new Error());
    });
    return () => {
      controller.abort();
      page.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
      window.removeEventListener('focus', wake);
    };
  }, [document.id, finished, jobId, processingRunId, refreshEvents, scopeValid, tenantId]);

  const openCurrent = async (current: IngestionStatusResponse) => {
    if (openController.current) return;
    const controller = new AbortController();
    openController.current = controller;
    setOpening(true);
    try {
      const opened = await onOpenCurrent(current, controller.signal);
      if (!controller.signal.aborted) setOpenFailed(!opened);
    } catch {
      if (!controller.signal.aborted) setOpenFailed(true);
    } finally {
      openController.current = null;
      if (!controller.signal.aborted) setOpening(false);
    }
  };

  const renderIndicator = (status: StepStatus) => {
    if (status === 'COMPLETED') {
      return (
        <div className="wbs-proc-indicator wbs-proc-indicator-completed" aria-label="Completed">
          <Check size={14} strokeWidth={3} />
        </div>
      );
    }
    if (status === 'IN_PROGRESS') {
      return (
        <div className="wbs-proc-indicator wbs-proc-indicator-current" aria-label="In Progress">
          <Loader2 size={14} color="#2563EB" className="wbs-spinner" />
        </div>
      );
    }
    if (status === 'FAILED') {
      return (
        <div className="wbs-proc-indicator wbs-proc-indicator-failed" aria-label="Failed">
          <AlertTriangle size={13} color="#FFFFFF" />
        </div>
      );
    }
    return <div className="wbs-proc-indicator wbs-proc-indicator-pending" aria-label="Pending" />;
  };

  if (!scopeValid || connectionError) {
    return (
      <div className="wbs-proc-container">
        <div className="app-missing-job-card" role="alert">
          <div className="app-missing-job-icon-box" style={{ backgroundColor: '#fee2e2', color: '#dc2626' }}>
            <AlertTriangle size={24} />
          </div>
          <h2 className="app-missing-job-title">Processing status unavailable</h2>
          <p className="app-missing-job-desc">{!scopeValid ? 'This document is unavailable in the current workspace.'
            : connectionError instanceof ReplacedRun ? connectionError.message : safeConnectionMessage(connectionError)}</p>
          {openFailed && <p>Could not open the current workflow. Check the project and try again.</p>}
          <div className="wbs-proc-error-actions">
            {connectionError instanceof ReplacedRun && <button type="button" disabled={opening}
              onClick={() => void openCurrent(connectionError.current)} className="app-missing-job-btn">
              {opening ? 'Opening workflow…' : 'Open current workflow'}
            </button>}
            <button type="button" onClick={() => onBack(false)} className="wbs-proc-back-btn">
              <ArrowLeft size={14} /> Back to project
            </button>
          </div>
        </div>
      </div>
    );
  }

  const reconnecting = connection === 'reconnecting';
  const reconnectNotice = <div className={reconnecting ? 'wbs-proc-error-actions' : 'sr-only'}>
    <span role="status">{reconnecting
      ? `Reconnecting. ${data ? 'Last confirmed stage: ' + data.stage.replace('_', ' ').toLowerCase() + '.' : 'Checking document processing.'}`
      : connection === 'restored' && 'Connection restored.'}</span>
    {reconnecting && <button type="button" className="wbs-proc-back-btn" onClick={() => refreshEvents.dispatchEvent(new Event('refresh'))}>
      <RefreshCw size={14} /> Check now
    </button>}
  </div>;

  if (!data) {
    return (
      <div className="wbs-state-loading" role="status" aria-live="polite">
        <Loader2 size={34} color="#0284C7" className="wbs-spinner" />
        <span className="wbs-state-loading-text">Checking document processing status...</span>
        {reconnectNotice}
      </div>
    );
  }

  if (data.overallStatus === 'FAILED' || snapshot?.status === 'CANCELLED') {
    return (
      <div className="wbs-proc-container">
        <div className="app-missing-job-card" role="alert">
          <div className="app-missing-job-icon-box" style={{ backgroundColor: '#fee2e2', color: '#dc2626' }}>
            <AlertTriangle size={24} />
          </div>
          <h2 className="app-missing-job-title">{snapshot?.status === 'CANCELLED' ? 'Document processing cancelled' : 'Document processing stopped'}</h2>
          {snapshot?.status !== 'CANCELLED' && <p className="app-missing-job-desc">{data.errorMessage}</p>}
          <button type="button" onClick={() => onBack(false)} className="app-missing-job-btn">
            <ArrowLeft size={14} /> Back to project
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="wbs-proc-container">
      <header className="wbs-proc-header">
        <div className="wbs-proc-header-row">
          <div>
            <h1 ref={headingRef} tabIndex={-1} className="wbs-proc-title">{data.title}</h1>
            <div className="wbs-proc-stage-label">{data.stage.replace('_', ' ').toLowerCase()}</div>
          </div>
          <span className="wbs-proc-progress-value">{data.progress}%</span>
        </div>
        {data.overallStatus === 'COMPLETED' && scopeValid && onContinue
          ? <CompletionNotice onContinue={onContinue} />
          : <p className="wbs-proc-subtitle" aria-live="polite">{data.subtitle}</p>}
        {snapshot && snapshot.attempt_count > 1 && <p>Attempt {snapshot.attempt_count} of {snapshot.maximum_attempts}</p>}
        {reconnectNotice}
        <div
          className="wbs-proc-overall-progress"
          role="progressbar"
          aria-label="Document processing progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={data.progress}
        >
          <div className="wbs-proc-overall-progress-fill" style={{ width: `${data.progress}%` }} />
        </div>
      </header>

      <div className="wbs-proc-files-banner">
        <div className="wbs-proc-file-card">
          <div className="wbs-proc-file-left">
            <div className={data.projectDoc.type === 'excel' ? 'wbs-proc-badge-excel' : 'wbs-proc-badge-pdf'}>
              {data.projectDoc.type === 'excel' ? (
                <FileSpreadsheet size={16} />
              ) : (
                <FileText size={16} />
              )}
            </div>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="wbs-proc-file-label">Project Document</div>
              <div className="wbs-proc-file-name">{data.projectDoc.name}</div>
              <div className="wbs-proc-file-size">{data.projectDoc.size}</div>
            </div>
          </div>
          <div className="wbs-proc-tag-success">
            <Check size={14} /> Uploaded successfully
          </div>
        </div>

        {data.templateDoc && (
          <div className="wbs-proc-file-card">
            <div className="wbs-proc-file-left">
              <div className="wbs-proc-badge-excel">
                <FileSpreadsheet size={16} />
              </div>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div className="wbs-proc-file-label">WBS Reference Template</div>
                <div className="wbs-proc-file-name">{data.templateDoc.name}</div>
                <div className="wbs-proc-file-size">{data.templateDoc.size}</div>
              </div>
            </div>
            <div className="wbs-proc-tag-success">
              <Check size={14} /> Uploaded successfully
            </div>
          </div>
        )}
      </div>

      <div className="wbs-proc-grid">
        <div className="wbs-proc-steps-card">
          <h2 className="wbs-proc-steps-title">Processing Steps</h2>
          <div aria-live="polite">
            {data.steps.map((step, idx) => {
              const isLast = idx === data.steps.length - 1;
              const isCompleted = step.status === 'COMPLETED';

              return (
                <div key={step.id} className="wbs-proc-step-row">
                  {!isLast && (
                    <div
                      className={`wbs-proc-line ${
                        isCompleted ? 'wbs-proc-line-completed' : ''
                      }`}
                    />
                  )}
                  {renderIndicator(step.status)}
                  <div className="wbs-proc-step-content">
                    <div className="wbs-proc-step-name">{step.title}</div>
                    <div className="wbs-proc-step-desc">{step.description}</div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="wbs-proc-side-card">
          <div className="wbs-proc-side-illustration">
            {data.overallStatus === 'COMPLETED'
              ? <ShieldCheck size={56} color="#16803c" strokeWidth={1.5} />
              : <FileText size={56} color="#2563EB" strokeWidth={1.5} />}
          </div>
          <h2 className="wbs-proc-side-title">{data.sideCard.title}</h2>
          <p className="wbs-proc-side-desc">{data.sideCard.description}</p>
          {data.overallStatus === 'PROCESSING' && (
            <p className="wbs-proc-background-note">You can leave this page and return without restarting processing.</p>
          )}
        </div>
      </div>

      <div className="wbs-proc-footer">
        <button
          type="button"
          onClick={() => onBack(data.overallStatus === 'COMPLETED')}
          className={data.overallStatus === 'COMPLETED' ? 'app-missing-job-btn' : 'wbs-proc-back-btn'}
        >
          <ArrowLeft size={14} /> Back to project
        </button>
      </div>
    </div>
  );
}
