import { useEffect, useState, useRef } from 'react';
import { 
  Check, 
  Loader2, 
  FileText, 
  AlertTriangle, 
  RefreshCw,
  ArrowLeft
} from 'lucide-react';
import {
  cancelJob,
  getJob,
} from '../services/jobsApi';
import { importGenerationResult } from '../services/generationsApi';
import { pollResource } from '../services/polling';
import { presentGenerationJob } from '../services/workflowPresentation';
import type { JobResponse, JobStatusResponse, StepStatus } from '../services/workflowTypes';
import './AnalyzingProjectScreen.css';

interface AnalyzingProjectScreenProps {
  tenantId: string;
  jobId: string;
  projectName: string;
  canFinalize?: boolean;
  onAnalysisComplete?: (wbsVersionId: string) => void;
  onError?: (errorDetails: string) => void;
  onRetryGeneration?: (job: JobResponse | null, signal: AbortSignal) => Promise<void>;
  onCancel?: () => void;
  onLeave?: () => void;
}

export default function AnalyzingProjectScreen({
  tenantId,
  jobId,
  projectName,
  canFinalize = true,
  onAnalysisComplete,
  onError,
  onRetryGeneration,
  onCancel,
  onLeave,
}: AnalyzingProjectScreenProps) {
  const [jobData, setJobData] = useState<JobStatusResponse | null>(null);
  const [isFatalError, setIsFatalError] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusCheck, setStatusCheck] = useState(0);
  const [externalJob, setExternalJob] = useState(false);
  const [retryAvailable, setRetryAvailable] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const observedJob = useRef<JobResponse | null>(null);
  const retryController = useRef<AbortController | null>(null);

  const isMissingJobId = !jobId || jobId.trim() === '';

  const onAnalysisCompleteRef = useRef(onAnalysisComplete);
  const onErrorRef = useRef(onError);
  useEffect(() => () => retryController.current?.abort(), []);

  useEffect(() => {
    onAnalysisCompleteRef.current = onAnalysisComplete;
  }, [onAnalysisComplete]);

  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  useEffect(() => {
    if (isMissingJobId) {
      return;
    }

    const controller = new AbortController();
    const run = async () => {
      try {
        const job = await pollResource({
          signal: controller.signal,
          timeoutMs: 45 * 60_000,
          request: async (signal) => {
            const nextJob = await getJob(tenantId, jobId, signal);
            if (signal.aborted) throw signal.reason;
            observedJob.current = nextJob;
            setExternalJob(nextJob.execution_backend === 'external_wbs');
            setJobData(presentGenerationJob(nextJob, projectName));
            return nextJob.result_ready && canFinalize
              ? importGenerationResult(tenantId, jobId, signal) : nextJob;
          },
          isTerminal: (value) => ['COMPLETED', 'FAILED', 'CANCELLED'].includes(value.status),
        });
        if (controller.signal.aborted) return;
        if (job.status === 'COMPLETED') {
          const versionId = job.result_payload.wbs_version_id;
          if (typeof versionId !== 'string' || !versionId) {
            throw new Error('Generation completed without a WBS version identifier.');
          }
          onAnalysisCompleteRef.current?.(versionId);
          return;
        }
        const reason = job.error_message || 'WBS generation was cancelled or failed.';
        setRetryAvailable(job.execution_backend !== 'external_wbs' || job.restart_allowed === true);
        setIsFatalError(true);
        setErrorMessage(reason);
        onErrorRef.current?.(reason);
      } catch (err: unknown) {
        if (controller.signal.aborted) return;
        const reason = err instanceof Error ? err.message : 'Lost connectivity to the analysis engine.';
        setRetryAvailable(true);
        setIsFatalError(true);
        setErrorMessage(reason);
        onErrorRef.current?.(reason);
      }
    };
    void run();
    return () => controller.abort();
  }, [canFinalize, isMissingJobId, jobId, projectName, statusCheck, tenantId]);

  const handleCheckStatus = () => {
    setIsFatalError(false);
    setErrorMessage(null);
    setStatusCheck((prev) => prev + 1);
  };

  const handleRetryGeneration = async () => {
    if (!onRetryGeneration || retryController.current) return;
    const controller = new AbortController();
    retryController.current = controller;
    setRetrying(true);
    try {
      await onRetryGeneration(observedJob.current, controller.signal);
      if (!controller.signal.aborted) handleCheckStatus();
    } catch (error) {
      if (!controller.signal.aborted) {
        setErrorMessage(error instanceof Error ? error.message : 'Generation could not be retried.');
      }
    } finally {
      retryController.current = null;
      if (!controller.signal.aborted) setRetrying(false);
    }
  };

  const handleCancel = async () => {
    if (externalJob && onLeave) {
      onLeave();
      return;
    }
    if (!externalJob) {
      try {
        await cancelJob(tenantId, jobId);
      } catch {
        // The job may have become terminal before cancellation.
      }
    }
    onCancel?.();
  };

  const renderIndicator = (status: StepStatus) => {
    if (status === 'COMPLETED') {
      return (
        <div className="wbs-indicator-completed" aria-label="Step completed">
          <Check size={16} strokeWidth={2.6} />
        </div>
      );
    }

    if (status === 'IN_PROGRESS') {
      return (
        <div className="wbs-indicator-in-progress" aria-label="Step in progress">
          <Loader2
            size={16}
            color="#2563EB"
            className="wbs-spinner"
          />
        </div>
      );
    }

    if (status === 'FAILED') {
      return (
        <div className="wbs-indicator-failed" aria-label="Step failed">
          <AlertTriangle size={15} color="#DC2626" />
        </div>
      );
    }

    return <div className="wbs-indicator-pending" aria-label="Step pending" />;
  };

  if (isMissingJobId) {
    return (
      <div className="wbs-missing-id-card">
        <div className="wbs-error-icon-box">
          <AlertTriangle size={24} />
        </div>
        <h2 className="wbs-card-title">Missing Job ID</h2>
        <p className="wbs-card-description">
          No active analysis job ID was provided. Please return to Step 1 and upload your project files.
        </p>
        {onCancel && (
          <button
            type="button"
            onClick={handleCancel}
            className="wbs-btn-primary"
          >
            Back to Document Upload
          </button>
        )}
      </div>
    );
  }

  if (isFatalError) {
    return (
      <div className="wbs-fatal-error-card">
        <div className="wbs-error-icon-box">
          <AlertTriangle size={24} strokeWidth={2.2} />
        </div>

        <h2 className="wbs-card-title">Analysis Pipeline Interrupted</h2>

        <p className="wbs-fatal-description" role="alert">
          {errorMessage || 'The automated WBS generation process encountered an unrecoverable exception.'}
        </p>

        <div className="wbs-error-actions">
          {onCancel && (
            <button
              type="button"
              onClick={handleCancel}
              disabled={retrying}
              className="wbs-btn-secondary"
            >
              {externalJob ? 'Return to Workspace' : 'Cancel & Return'}
            </button>
          )}

          <button
            type="button"
            onClick={handleCheckStatus}
            className="wbs-btn-secondary"
            disabled={retrying}
          >
            <RefreshCw size={14} /> Check status
          </button>
          {retryAvailable && onRetryGeneration && (
            <button type="button" className="wbs-btn-primary" disabled={retrying}
              onClick={() => void handleRetryGeneration()}>
              {retrying ? 'Retrying generation…' : 'Retry generation'}
            </button>
          )}
        </div>
      </div>
    );
  }

  if (!jobData) {
    return (
      <div className="wbs-init-loading">
        <Loader2
          size={36}
          color="#0284C7"
          className="wbs-spinner"
        />
        <p className="wbs-init-loading-text">
          Initializing AI pipeline inspection...
        </p>
      </div>
    );
  }

  const sideCardTitle = jobData.sideCard?.title || 'Decomposing Requirements';
  const sideCardDescription =
    jobData.sideCard?.description ||
    'Aligning project deliverables with WBS hierarchy standard.';

  return (
    <div className="wbs-analysis-container">
      {/* Header with Cancel Button */}
      <header className="wbs-analysis-header">
        <div className="wbs-analysis-header-row">
          <h1 className="wbs-analysis-title">{jobData.title}</h1>

          {onCancel && (
            <button
              type="button"
              onClick={handleCancel}
              className="wbs-cancel-btn"
            >
              <ArrowLeft size={14} /> {externalJob ? 'Return to Workspace' : 'Cancel Analysis'}
            </button>
          )}
        </div>
        <p className="wbs-analysis-subtitle">{jobData.subtitle}</p>
      </header>

      {/* Stepper Grid */}
      <div className="wbs-stepper-grid">
        <div className="wbs-stepper-track" aria-live="polite">
          {jobData.steps.map((step, index) => {
            const isLast = index === jobData.steps.length - 1;
            const isCompleted = step.status === 'COMPLETED';
            const isInProgress = step.status === 'IN_PROGRESS';
            const isFailed = step.status === 'FAILED';
            const isInactive = !isCompleted && !isInProgress && !isFailed;
            const progressVal = (step as { progress?: number }).progress;

            return (
              <div key={step.id} className="wbs-step-row">
                {!isLast && (
                  <div
                    className={`wbs-step-line ${
                      isCompleted
                        ? 'wbs-step-line-completed'
                        : isFailed
                        ? 'wbs-step-line-failed'
                        : 'wbs-step-line-pending'
                    }`}
                  />
                )}

                <div className="wbs-step-indicator-wrapper">
                  {renderIndicator(step.status)}
                </div>

                <div className="wbs-step-body">
                  <div
                    className={`wbs-step-title ${
                      isInactive ? 'wbs-step-title-inactive' : 'wbs-step-title-active'
                    }`}
                  >
                    {step.title}
                  </div>
                  <div
                    className={`wbs-step-desc ${
                      isInactive ? 'wbs-step-desc-inactive' : 'wbs-step-desc-active'
                    }`}
                  >
                    {step.description}
                  </div>

                  {isInProgress && typeof progressVal === 'number' && (
                    <div className="wbs-step-progress-track" role="progressbar"
                      aria-label={step.title} aria-valuenow={progressVal} aria-valuemin={0} aria-valuemax={100}>
                      <div
                        className="wbs-step-progress-fill"
                        style={{ width: `${progressVal}%` }}
                      />
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div className="wbs-side-card">
          <div className="wbs-side-card-icon-box">
            <FileText size={44} color="#3B82F6" strokeWidth={1.5} />
          </div>

          <h2 className="wbs-side-card-title">{sideCardTitle}</h2>
          <p className="wbs-side-card-desc">{sideCardDescription}</p>
        </div>
      </div>
    </div>
  );
}
