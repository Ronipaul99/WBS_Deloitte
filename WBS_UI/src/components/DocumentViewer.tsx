import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react';
import { Download, FileText, X } from 'lucide-react';
import { getDocument, readDocumentFile } from '../services/documentsApi';
import { findEvidenceExcerpt } from '../services/evidenceText';
import type { DocumentResponse } from '../services/workflowTypes';
import './DocumentViewer.css';

const PdfDocumentPane = lazy(() => import('./PdfDocumentPane'));
const WordDocumentPane = lazy(() => import('./WordDocumentPane'));

export interface DocumentEvidence {
  text: string;
  pages: number[];
}

type Source = DocumentResponse | { id: string; project_id: string; file_name: string };

interface Props {
  tenantId: string;
  source: Source;
  evidence?: DocumentEvidence;
  onClose: () => void;
}

type Preview = { file: Blob; url: string; name: string; text?: string };

export default function DocumentViewer({ tenantId, source, evidence, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const selection = useRef<HTMLElement>(null);
  const { id: documentId, project_id: projectId } = source;

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const trigger = document.activeElement;
    const overflow = document.body.style.overflow;
    element.showModal();
    document.body.style.overflow = 'hidden';
    return () => {
      element.close();
      document.body.style.overflow = overflow;
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    const load = async () => {
      try {
        const metadata = await getDocument(tenantId, documentId, controller.signal);
        if (metadata.tenant_id !== tenantId || metadata.project_id !== projectId || metadata.id !== documentId) {
          throw new Error('The saved source document could not be verified.');
        }
        const { blob } = await readDocumentFile(tenantId, metadata, controller.signal);
        const text = blob.type.startsWith('text/plain') ? await blob.text() : undefined;
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setPreview({ file: blob, url, name: metadata.file_name, text });
      } catch (reason) {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'The source document could not be opened.');
      }
    };
    void load();
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [tenantId, documentId, projectId, attempt]);

  useEffect(() => {
    selection.current?.scrollIntoView({ block: 'center' });
  }, [preview, evidence]);

  let highlightedText;
  let partialTextMatch = false;
  if (preview?.text !== undefined && evidence) {
    const match = findEvidenceExcerpt(preview.text, evidence.text);
    if (match) {
      const { start, end, partial } = match;
      partialTextMatch = partial;
      highlightedText = <mark ref={selection}>{preview.text.slice(start, end)}</mark>;
    }
  }

  return <dialog ref={dialog} className="document-viewer" aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <div className="document-viewer-layout">
      <header className="document-viewer-header">
        <FileText size={21} aria-hidden="true" />
        <h2 id={titleId}>{preview?.name ?? source.file_name}</h2>
        {preview && <a className="document-viewer-action" href={preview.url} download={preview.name} aria-label="Download original">
          <Download size={16} aria-hidden="true" /><span>Download original</span>
        </a>}
        <button className="document-viewer-action" type="button" onClick={onClose} aria-label="Close document viewer" autoFocus>
          <X size={21} aria-hidden="true" />
        </button>
      </header>
      <div className={`document-viewer-body${evidence ? ' has-evidence' : ''}`}>
        <div className="document-viewer-main">
          {error ? <div className="document-viewer-message" role="alert">
            <p>{error}</p>
            <button type="button" className="document-viewer-action" onClick={() => { setError(''); setAttempt((value) => value + 1); }}>Try again</button>
          </div> : !preview ? <p className="document-viewer-message" role="status">Loading document…</p>
            : preview.file.type === 'application/pdf' ? <Suspense fallback={<p className="document-viewer-message" role="status">Opening PDF…</p>}>
              <PdfDocumentPane file={preview.file} evidence={evidence} />
            </Suspense> : /\.docx$/i.test(preview.name) ? <Suspense fallback={<p className="document-viewer-message" role="status">Opening Word document…</p>}>
              <WordDocumentPane file={preview.file} quote={evidence?.text} />
            </Suspense> : preview.text !== undefined ? <>
              {evidence && !highlightedText && <p className="document-viewer-notice" role="status">The cited text could not be matched in this file.</p>}
              {partialTextMatch && <p className="document-viewer-notice" role="status">Partial match. The matching excerpt is highlighted.</p>}
              {(!evidence || highlightedText) &&
                <pre className="document-viewer-text" tabIndex={0} aria-label="Document text">{evidence ? highlightedText : preview.text}</pre>}
            </> : <p className="document-viewer-message">Download the original to open this file format.</p>}
        </div>
        {evidence && <aside className="document-viewer-evidence" aria-label="Source evidence" tabIndex={0}>
          <h3>Source Evidence</h3>
          {evidence.pages.length > 0 && (preview?.file.type === 'application/pdf' || (!preview && /\.pdf$/i.test(source.file_name)))
            && <p>PDF {evidence.pages.length === 1 ? 'page' : 'pages'} {evidence.pages.join(', ')}</p>}
          {evidence.text && <blockquote>{evidence.text}</blockquote>}
        </aside>}
      </div>
    </div>
  </dialog>;
}
