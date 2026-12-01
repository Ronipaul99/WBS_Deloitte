import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, CheckCircle2, CircleAlert, FileText, FolderOpen, History, Loader2, RefreshCw } from 'lucide-react';
import { getWorkflow } from '../services/documentWorkflowsApi';
import { sessionFromState } from '../services/workflowApi';
import { startIngestion } from '../services/ingestionApi';
import { isExternalSubmission, startSummary, validateSummaryStatus } from '../services/summariesApi';
import { ApiError } from '../services/apiClient';
import { createWorkflowRequestKey } from '../services/documentFingerprint';
import { SummaryTiming } from '../services/summaryTiming';
import { startGeneration } from '../services/generationsApi';
import { startValidation } from '../services/validationsApi';
import { retryJob } from '../services/jobsApi';
import { pollResource } from '../services/polling';
import type { ExternalSummarySubmission, WorkflowSession, WorkflowState } from '../services/workflowTypes';
import ExternalSummaryProgress from './ExternalSummaryProgress';
import { useAuth } from '../auth/authContext';
import { PERMISSIONS } from '../auth/permissions';
import WorkflowDialog from '../components/WorkflowDialog';
import WorkflowStatusBadge from '../components/WorkflowStatusBadge';
import { workflowFileSize } from '../components/workflowUi';
import '../components/WorkflowSurfaces.css';

function WorkflowProgress({ state }: { state: WorkflowState }) {
  const positions: Record<string, number> = {
    DOCUMENT_READY: 0, INGESTING: 0, INGESTED: 1, SUMMARIZING: 1, SUMMARY_REVIEW: 1,
    SUMMARY_APPROVED: 2, GENERATING: 2, WBS_READY: 3, VALIDATING: 3, VALIDATED: 4,
  };
  const stages = ['ingestion', 'summary', 'generation', 'validation'];
  const stopped = state.stage === 'FAILED' || state.stage === 'CANCELLED';
  const current = state.source_requires_processing ? 0
    : stopped ? Math.max(0, stages.indexOf(state.failed_stage ?? 'ingestion'))
      : positions[state.stage] ?? 0;
  return <ol className="workflow-progress" aria-label="Workflow progress">
    {['Processing', 'Summary', 'WBS', 'Validation'].map((label, index) => {
      const done = index < current;
      const active = index === current;
      const needsAttention = active && (stopped || state.source_requires_processing);
      return <li key={label} className={done ? 'is-done' : needsAttention ? 'is-stopped' : active ? 'is-current' : ''}
        aria-current={active ? 'step' : undefined}>
        <span className="workflow-step-node" aria-hidden="true">{done ? <Check size={14} /> : needsAttention ? <CircleAlert size={14} /> : index + 1}</span>
        <span className="workflow-step-label">{label}</span>
        <span className="workflow-step-state">{done ? 'Complete' : needsAttention ? 'Needs attention' : active ? 'Current step' : 'Upcoming'}</span>
      </li>;
    })}
  </ol>;
}

function DocumentContext({ state }: { state: WorkflowState }) {
  return <div className="workflow-document">
    <span className="workflow-file-icon" aria-hidden="true"><FileText size={23} strokeWidth={1.6} /></span>
    <div className="workflow-document-copy">
      <strong className="workflow-file-title">{state.document.file_name}</strong>
      <p className="workflow-meta"><FolderOpen size={13} aria-hidden="true" />{state.project.name}
        <span aria-hidden="true">·</span>{workflowFileSize(state.document.size_bytes)}</p>
    </div>
  </div>;
}

interface Props {
  tenantId: string;
  state: WorkflowState;
  onResumed: (session: WorkflowSession) => void;
  onViewWbs: () => void;
  onBack: () => void;
}

export default function WorkflowCheckpointScreen({ tenantId, state, onResumed, onViewWbs, onBack }: Props) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const busy = busyAction !== null;
  const submittingSummary = busyAction === 'start_summary';
  const [error, setError] = useState<string | null>(null);
  const [submission, setSubmission] = useState<ExternalSummarySubmission | null>(null);
  const [summaryTiming, setSummaryTiming] = useState<SummaryTiming>();
  const [submissionNeedsCheck, setSubmissionNeedsCheck] = useState(false);
  const generationStopped = state.failed_stage === 'generation';
  const { can } = useAuth();
  const actionPending = useRef(false);
  const actionController = useRef<AbortController | null>(null);
  const summaryKey = useRef<{ runId: string | null; key: string } | null>(null);
  const canStartSummary = (checkpoint: WorkflowState) =>
    checkpoint.stage === 'INGESTED' && checkpoint.resume_screen === 'checkpoint'
    && !checkpoint.source_requires_processing && checkpoint.allowed_actions.includes('start_summary')
    && can(PERMISSIONS.SUMMARY_UPDATE);
  useEffect(() => () => actionController.current?.abort(), []);
  useEffect(() => {
    if (state.stage !== 'SUMMARIZING' || state.external_summary || submission) return;
    const controller = new AbortController();
    void pollResource({
      signal: controller.signal,
      request: (signal) => getWorkflow(tenantId, state.workflow_id, signal),
      isTerminal: (next) => next.stage !== 'SUMMARIZING',
    }).then(async (next) => {
      const session = await sessionFromState(tenantId, next, controller.signal);
      if (!controller.signal.aborted) onResumed(session);
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Status is temporarily unavailable.');
    });
    return () => controller.abort();
  }, [onResumed, state.external_summary, state.stage, state.workflow_id, submission, tenantId]);

  const act = async (action: string) => {
    const recoveringSummary = action === 'refresh' && submissionNeedsCheck;
    if (actionPending.current || (action === 'start_summary' && (submissionNeedsCheck || !canStartSummary(state)))) return;
    actionPending.current = true;
    const controller = new AbortController();
    actionController.current = controller;
    setBusyAction(action);
    setError(null);
    let summaryAccepted = false;
    let nextWorkflowId = state.workflow_id;
    try {
      if (action === 'start_ingestion' || (action === 'retry' && state.failed_stage === 'ingestion')) {
        await startIngestion(tenantId, state.document_id);
      } else if (action === 'start_summary') {
        const timing = new SummaryTiming();
        timing.record('click');
        setSummaryTiming(timing);
        if (!summaryKey.current || summaryKey.current.runId !== state.processing_run_id) {
          summaryKey.current = { runId: state.processing_run_id, key: createWorkflowRequestKey() };
        }
        const result = await startSummary(tenantId, state.document_id, controller.signal, state.workflow_id, summaryKey.current.key);
        if (controller.signal.aborted) return;
        summaryAccepted = true;
        if (isExternalSubmission(result)) {
          timing.bindRequest(result.request_id);
          timing.record('post-received');
          setSubmission(result);
          return;
        }
      } else if (state.summary_id && (action === 'start_generation' || (
        action === 'retry' && state.failed_stage === 'generation' && state.job?.execution_backend === 'external_wbs'
      ))) {
        const job = await startGeneration(tenantId, state.project_id, {
          documentId: state.document_id, summaryId: state.summary_id, templateId: state.template?.id ?? null,
          workflowId: state.workflow_id, expectedRevision: state.checkpoint_revision,
          summaryRevision: state.summary_revision ?? undefined,
          retryJobId: action === 'retry' ? state.job?.id : undefined,
        }, controller.signal);
        nextWorkflowId = job.workflow_id ?? state.workflow_id;
      } else if (action === 'retry' && state.failed_stage === 'validation' && state.wbs_version_id) {
        await startValidation(tenantId, state.wbs_version_id, undefined, true);
      } else if (action === 'retry' && state.job) {
        await retryJob(tenantId, state.job.id);
      }
      const next = await getWorkflow(tenantId, nextWorkflowId, controller.signal);
      if (controller.signal.aborted) return;
      if (recoveringSummary) {
        if (next.project_id !== state.project_id || next.document_id !== state.document_id
          || next.processing_run_id !== state.processing_run_id || next.ingestion_job_id !== state.ingestion_job_id) {
          setError('The document workflow changed. Return to the project to open the current workflow.');
          return;
        }
        if (next.external_summary) {
          validateSummaryStatus(next.external_summary, state.document_id, state.workflow_id, next.external_summary.request_id);
          summaryTiming?.bindRequest(next.external_summary.request_id);
        }
      }
      const session = await sessionFromState(tenantId, next, controller.signal);
      if (controller.signal.aborted) return;
      if (recoveringSummary) {
        if (next.external_summary || next.stage !== 'INGESTED' || canStartSummary(next)) {
          setSubmissionNeedsCheck(false);
        } else setError('The saved workflow does not currently allow another summary request.');
      }
      onResumed(session);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (action === 'start_summary') {
        const rejected = reason instanceof ApiError && [400, 401, 403, 404, 422].includes(reason.status);
        setSubmissionNeedsCheck(true);
        if (summaryAccepted) setError('Summary submission was accepted. Check saved status to continue.');
        else if (rejected) setError('Summary submission was rejected. Check saved status for available actions.');
        else setError('Summary submission could not be confirmed. Check saved status to see whether a request was saved.');
      } else if (recoveringSummary) {
        setError('Saved summary status could not be checked. Try Check saved status again.');
      } else setError(reason instanceof Error ? reason.message : 'The saved workflow could not be continued.');
    } finally {
      actionPending.current = false;
      if (!controller.signal.aborted) setBusyAction(null);
    }
  };
  const external = state.external_summary ?? submission;
  if (external && (!state.failed_stage || state.failed_stage === 'summary')) return <ExternalSummaryProgress
    key={`${tenantId}:${state.project_id}:${state.document_id}:${state.workflow_id}:${state.processing_run_id}:${external.request_id}`}
    tenantId={tenantId} state={state} initial={external} timing={summaryTiming}
    onBack={onBack} onResumed={onResumed} />;
  const labels: Record<string, string> = {
    start_ingestion: 'Start document processing', start_summary: 'Generate summary',
    start_generation: 'Generate WBS', retry: generationStopped ? 'Retry generation' : 'Retry failed step',
  };
  const complete = state.stage === 'INGESTED' && !state.source_requires_processing;
  const showStartSummary = !submissionNeedsCheck && canStartSummary(state);
  const actions = state.allowed_actions.filter((action) => labels[action]
    && (action !== 'start_summary' || showStartSummary));
  const nextCopy: Record<string, [string, string]> = {
    start_ingestion: ['Prepare your document', 'Process this document to extract its content and prepare it for the next step.'],
    start_summary: ['Your next step: generate a summary', 'Create a summary from the processed document, then review it before generating your WBS.'],
    start_generation: ['Ready to build your WBS', 'Continue from the approved summary and the saved workflow settings.'],
    retry: ['Continue from the step that stopped', 'Earlier saved work is preserved. Retry when you are ready to continue.'],
  };
  const next = nextCopy[actions[0]] ?? ['Your progress is saved',
    state.stage === 'SUMMARIZING' ? 'Your summary is being generated. This view will update when it is ready.'
      : complete && !submissionNeedsCheck ? 'You can return to the project to view the saved document.'
      : 'Check the latest status or open the available results to continue.'];
  const actionButtons = <>
    {actions.map((action, index) => <button key={action} type="button"
      className={`workflow-button workflow-button-${index === 0 ? 'primary' : 'secondary'}`}
      data-dialog-focus={index === 0 ? '' : undefined} disabled={busy} onClick={() => void act(action)}>
      {busy ? <Loader2 size={16} className="workflow-spin" aria-hidden="true" /> : null}
      {labels[action]}<ArrowRight size={15} aria-hidden="true" />
    </button>)}
    {state.allowed_actions.includes('view_wbs') && <button type="button"
      className={`workflow-button workflow-button-${actions.length ? 'secondary' : 'primary'}`}
      disabled={busy} onClick={onViewWbs}>View saved WBS<ArrowRight size={15} aria-hidden="true" /></button>}
  </>;
  const notices = <>
    {state.failed_stage && <div className="workflow-notice"><CircleAlert size={17} aria-hidden="true" />
      <p>{generationStopped && state.job?.error_message
        ? state.job.error_message : `The ${state.failed_stage} step stopped. Earlier saved work is preserved.`}</p></div>}
    {state.source_requires_processing && <div className="workflow-notice"><RefreshCw size={17} aria-hidden="true" /><p>Document processing needs to be refreshed for the current processing version. Saved edits and results are preserved.</p></div>}
    {state.validation_stale && <div className="workflow-notice"><CircleAlert size={17} aria-hidden="true" /><p>The saved validation applies to an earlier WBS revision.</p></div>}
    {error && <p className="workflow-alert" role="alert">{error}</p>}
  </>;
  if (complete) return <WorkflowDialog title="Document processed successfully" eyebrow="Document workflow"
    description={actions.includes('start_summary') ? 'Your document has been processed. Continue with a summary when you are ready.'
      : 'Document processing is complete.'}
    icon={<CheckCircle2 size={27} strokeWidth={1.7} />} tone="success" busy={busy} onClose={onBack}
    footer={<>
      <button type="button" className="workflow-button workflow-button-secondary" disabled={busy}
        data-dialog-focus={!actions.length ? '' : undefined} onClick={onBack}>Back to project</button>
      {submissionNeedsCheck && <button type="button" className="workflow-button workflow-button-secondary" disabled={busy}
        onClick={() => void act('refresh')}>Check saved status</button>}
      {actionButtons}
    </>}>
    <div className="workflow-success-document"><DocumentContext state={state} /><WorkflowProgress state={state} /></div>
    <div className="workflow-success-note">
      {submittingSummary ? <p role="status">Submitting summary request</p> : <><h3>{next[0]}</h3><p>{next[1]}</p></>}
    </div>
    {notices}
  </WorkflowDialog>;
  return (
    <section className="workflow-checkpoint" aria-labelledby="saved-workflow-title" aria-busy={busy}>
      <button type="button" className="workflow-back" disabled={busy} onClick={onBack}><ArrowLeft size={15} aria-hidden="true" />Back to project</button>
      <header className="workflow-checkpoint-header"><div><p className="workflow-eyebrow">Document workflow</p>
        <h1 id="saved-workflow-title">Continue saved work</h1>
        <p className="workflow-description">Everything you have saved is here. Continue from the next available step.</p></div>
        <div role="status"><WorkflowStatusBadge stage={state.stage} needsRefresh={state.source_requires_processing} /></div>
      </header>
      <div className="workflow-panel">
        <DocumentContext state={state} />
        <WorkflowProgress state={state} />
        <div className="workflow-next">
          {submittingSummary ? <p role="status">Submitting summary request</p> : <><h3>{next[0]}</h3><p>{next[1]}</p></>}
          {notices}
        </div>
        <footer className="workflow-panel-footer">
          {!generationStopped && <button type="button" className="workflow-button workflow-button-quiet" disabled={busy} onClick={() => void act('refresh')}>
            <RefreshCw size={14} className={busy ? 'workflow-spin' : ''} aria-hidden="true" />Check saved status
          </button>}
          <div className="workflow-actions">
            {generationStopped && <button type="button" className="workflow-button workflow-button-secondary"
              disabled={busy} onClick={() => void act('refresh')}>
              <RefreshCw size={14} className={busyAction === 'refresh' ? 'workflow-spin' : ''} aria-hidden="true" />Check status
            </button>}
            {actionButtons}
          </div>
        </footer>
      </div>
      <p className="workflow-reassurance"><History size={15} aria-hidden="true" />Continuing uses this document’s saved workflow.</p>
    </section>
  );
}
