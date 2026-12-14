import { useEffect, useState } from 'react';
import { getWbsMappingReview } from '../services/wbsApi';
import type {
  WbsMappingReview as Review, WbsNode, WbsResultPayload, WbsSourceEvidence,
} from '../services/workflowTypes';

interface Props {
  tenantId: string;
  draft: WbsResultPayload;
  onOpenStep: (node: WbsNode) => void;
  onOpenEvidence?: (evidence: WbsSourceEvidence) => void;
  onAddRequirement?: (title?: string, evidence?: WbsSourceEvidence, providerItemId?: string) => void;
  onUnlink?: (node: WbsNode, requirementId: string) => void;
}

export default function WbsMappingReview({
  tenantId, draft, onOpenStep, onOpenEvidence, onAddRequirement, onUnlink,
}: Props) {
  const [review, setReview] = useState<Review>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const [plannerLimit, setPlannerLimit] = useState(15);
  const [templateLimit, setTemplateLimit] = useState(15);

  useEffect(() => {
    const controller = new AbortController();
    void getWbsMappingReview(tenantId, draft.versionId, controller.signal)
      .then(details => { if (!controller.signal.aborted) setReview(details); })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : 'Mapping details could not be loaded.');
        }
      });
    return () => controller.abort();
  }, [tenantId, draft.versionId, attempt]);

  const byRequirement = new Map<string, WbsNode[]>();
  function collect(items: WbsNode[]) {
    for (const node of items) {
      if (node.sourceClassification !== 'ai_added' && !node.isAiAdded) {
        for (const id of new Set(node.requirementIds)) {
          const linked = byRequirement.get(id) ?? [];
          linked.push(node);
          byRequirement.set(id, linked);
        }
      }
      collect(node.children ?? []);
    }
  }
  collect(draft.wbsTree);
  const repeated = (draft.mappingDetails?.requirements ?? []).flatMap(requirement => {
    const links = (byRequirement.get(requirement.id) ?? [])
      .filter(node => !requirement.blockedNodeIds.includes(node.id));
    return links.length > 1 ? [{ requirement, links }] : [];
  });
  const term = query.trim().toLowerCase();
  const addedProviderItems = new Set(draft.mappingDetails?.requirements.map(item => item.plannerReviewItemId));
  const planner = review?.plannerItems.filter(item =>
    [item.id, item.title, item.kind, item.reason].some(value => value?.toLowerCase().includes(term)),
  ) ?? [];
  const templates = review?.templateItems.filter(item =>
    [item.code, item.reason].some(value => value.toLowerCase().includes(term)),
  ) ?? [];

  return <section className="wbs-insight-card wbs-mapping-review" aria-labelledby="mapping-review-title">
    <div className="wbs-mapping-review-header">
      <h3 id="mapping-review-title" className="wbs-insight-title">Mapping review</h3>
      {onAddRequirement && <button type="button" className="wbs-view-doc-btn"
        onClick={() => onAddRequirement()}>Add sourced requirement</button>}
    </div>
    {review?.sourcePassages != null && review.reviewedPassages != null &&
      <p className="wbs-insight-desc">{review.reviewedPassages} of {review.sourcePassages} source passages reviewed by the provider.</p>}
    <details>
      <summary>Requirements linked to multiple steps ({repeated.length})</summary>
      <p className="wbs-insight-desc">Review each link. A requirement may legitimately apply to multiple steps or units.</p>
      {repeated.length === 0 && <p className="wbs-insight-desc">No repeated links in this draft.</p>}
      <ul className="wbs-mapping-review-list">{repeated.map(({ requirement, links }) => (
        <li key={requirement.id}>
          <strong>{requirement.title}</strong>
          <ul>{links.map(node => <li key={node.id} className="wbs-mapping-review-link">
            <button type="button" className="wbs-view-doc-btn" onClick={() => onOpenStep(node)}>
              {node.code} {node.name}
            </button>
            {onUnlink && <button type="button" className="wbs-node-op-btn"
              onClick={() => onUnlink(node, requirement.id)}>Unlink</button>}
          </li>)}</ul>
        </li>
      ))}</ul>
    </details>
    {error ? <div role="alert">
      <p className="wbs-insight-desc">{error}</p>
      <button type="button" className="wbs-view-doc-btn"
        onClick={() => { setError(''); setAttempt(value => value + 1); }}>Retry mapping review</button>
    </div> : !review ? <p role="status" className="wbs-insight-desc">Loading mapping details…</p> : <>
      {review.unresolvedSources.length > 0 && <details>
        <summary>Source passages needing review ({review.unresolvedSources.length})</summary>
        <ul className="wbs-mapping-review-list">{review.unresolvedSources.map(source => (
          <li key={source.id} className="wbs-mapping-review-link">
            <strong>{source.id}</strong>
            {source.reason && <span>{source.reason}</span>}
            {source.pages.length ? source.pages.map(page =>
              onOpenEvidence ? <button key={page} type="button" className="wbs-view-doc-btn"
                onClick={() => onOpenEvidence({
                  text: '', document: review.sourceDocument, section: `PDF page ${page}`, pages: [page],
                })}>Open PDF page {page}</button> : <span key={page}>PDF page {page}</span>,
            ) : <span>Page unavailable</span>}
          </li>
        ))}</ul>
      </details>}
      <label className="wbs-form-label">
        Filter planner and template review
        <input className="wbs-form-input" type="search" value={query} onChange={event => {
          setQuery(event.target.value); setPlannerLimit(15); setTemplateLimit(15);
        }} />
      </label>
      <details>
        <summary>Recorded scope awaiting planner review ({planner.length})</summary>
        <p className="wbs-insight-desc">Confirm applicability and cite the source clause before adding a requirement.</p>
        <ul className="wbs-mapping-review-list">{planner.slice(0, plannerLimit).map(item => (
          <li key={item.id}>
            <strong>{item.title}</strong>
            {item.kind && <p className="wbs-insight-desc">{item.kind}</p>}
            {item.reason && <p className="wbs-insight-desc">{item.reason}</p>}
            <div className="wbs-mapping-review-link">
              {item.evidence && onOpenEvidence && <button type="button" className="wbs-view-doc-btn"
                onClick={() => onOpenEvidence(item.evidence!)}>View source evidence</button>}
              {addedProviderItems.has(item.id) ? <span className="wbs-insight-desc">Added for source review</span> :
                onAddRequirement && <button type="button" className="wbs-view-doc-btn"
                  onClick={() => onAddRequirement(item.title, item.evidence, item.id)}>Add as requirement</button>}
            </div>
          </li>
        ))}</ul>
        {planner.length > plannerLimit && <button type="button" className="wbs-view-doc-btn"
          onClick={() => setPlannerLimit(count => count + 15)}>Show more scope items</button>}
      </details>
      <details>
        <summary>Template rows awaiting applicability review ({templates.length})</summary>
        <ul className="wbs-mapping-review-list">{templates.slice(0, templateLimit).map((item, index) => (
          <li key={`${item.code}-${index}`}>
            <strong>{item.code}</strong>
            <p className="wbs-insight-desc">{item.reason || 'Applicability needs review.'}</p>
          </li>
        ))}</ul>
        {templates.length > templateLimit && <button type="button" className="wbs-view-doc-btn"
          onClick={() => setTemplateLimit(count => count + 15)}>Show more template rows</button>}
      </details>
    </>}
  </section>;
}
