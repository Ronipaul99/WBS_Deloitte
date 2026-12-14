import { useEffect, useState } from 'react';
import { getWbsMappingReview } from '../services/wbsApi';
import type { WbsMappingReview, WbsResultPayload } from '../services/workflowTypes';

export default function WbsMappingOverview({ tenantId, draft, onOpenReview }: {
  tenantId: string;
  draft: WbsResultPayload;
  onOpenReview: () => void;
}) {
  const [review, setReview] = useState<WbsMappingReview>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void getWbsMappingReview(tenantId, draft.versionId, controller.signal).then(
      result => { if (!controller.signal.aborted) setReview(result); },
      () => { if (!controller.signal.aborted) setFailed(true); },
    );
    return () => controller.abort();
  }, [tenantId, draft.versionId, attempt]);

  const details = draft.mappingDetails;
  const status = draft.mappingStatus;
  if (!details || !status) return null;
  const total = draft.scopeCoverage.totalRequirements;
  const reviewed = review?.reviewedPassages;
  const passages = review?.sourcePassages;
  const outstanding = review?.outstanding;
  const metrics = [
    ['Template rows awaiting applicability review', details.templateRows ? `${details.templateApplicabilityReview} / ${details.templateRows}` : 'Unavailable'],
    ['Confirmed template mappings', details.templateRows ? `${details.templateMatched} / ${details.templateRows}` : 'Unavailable'],
    ['WBS activities needing source review', `${status.unresolvedActivities} / ${status.activities}`],
    ['Actionable requirements without approved evidence', `${total - status.approved} / ${total}`],
  ];
  const reviewRows = [
    ['Recorded scope items awaiting planner review', details.plannerReview],
    ['Unreviewed source passages', reviewed != null && passages != null ? Math.max(0, passages - reviewed) : null],
    ['Unresolved source windows', outstanding?.sourceWindows],
    ['Outstanding provider review issues', outstanding?.reviewIssues],
    ['Completion blockers', outstanding?.completionBlockers],
    ['New activities proposed by the provider', outstanding?.proposedAdditions],
  ] as const;

  return <section className="wbs-mapping-overview" aria-labelledby="wbs-mapping-overview">
    <div className="wbs-mapping-review-header">
      <h2 className="wbs-unmapped-title" id="wbs-mapping-overview">Mapping status</h2>
      <button type="button" className="wbs-view-doc-btn" onClick={onOpenReview}>Open mapping review</button>
    </div>
    <dl className="wbs-coverage-grid">
      {metrics.map(([label, value]) => <div key={label} className="wbs-coverage-kpi-box">
        <dt className="wbs-coverage-kpi-label">{label}</dt>
        <dd className="wbs-kpi-val-total">{value}</dd>
      </div>)}
    </dl>
    <p className="wbs-insight-desc">Template rows awaiting applicability review may be outside the project scope.</p>
    <h3 className="wbs-insight-title">Outstanding review</h3>
    {failed && <div role="alert">
      <p className="wbs-insight-desc">Provider review details could not be loaded.</p>
      <button type="button" className="wbs-view-doc-btn"
        onClick={() => { setFailed(false); setAttempt(value => value + 1); }}>Retry</button>
    </div>}
    <dl className="wbs-mapping-counts">
      {reviewRows.map(([label, value]) => <div key={label}>
        <dt>{label}</dt>
        <dd>{value ?? (review || failed ? 'Unavailable' : 'Loading…')}</dd>
      </div>)}
    </dl>
    <p className="wbs-insight-desc">These counts overlap. Each measures a different part of the provider’s review.</p>
  </section>;
}
