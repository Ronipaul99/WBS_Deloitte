import { useEffect, useRef, useState } from 'react';
import {
  AnnotationMode, GlobalWorkerOptions, TextLayer, getDocument,
  type PDFDocumentProxy, type RenderTask,
} from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?worker&url';
import 'pdfjs-dist/web/pdf_viewer.css';
import {
  comparePartialEvidence, evidenceOffsets, findPartialEvidence, normalizeEvidence, preparePartialEvidence,
  type EvidenceRange, type PartialEvidenceMatch,
} from '../services/evidenceText';
import type { DocumentEvidence } from './DocumentViewer';

GlobalWorkerOptions.workerSrc = workerUrl;

interface LocatedEvidence {
  matches: Map<number, EvidenceRange>;
  partial: boolean;
}

async function locateEvidence(
  pdf: PDFDocumentProxy, evidence: DocumentEvidence, signal: AbortSignal,
): Promise<LocatedEvidence> {
  const needle = normalizeEvidence(evidence.text);
  const matches = new Map<number, EvidenceRange>();
  const exact = { matches, partial: false };
  if (!needle) return exact;
  const partialQuote = preparePartialEvidence(evidence.text);
  let bestPartial: (PartialEvidenceMatch & { page: number }) | undefined;
  const cited = [...new Set(evidence.pages.filter((page) => page >= 1 && page <= pdf.numPages))].sort((a, b) => a - b);
  const pages = cited.length ? cited : Array.from({ length: pdf.numPages }, (_, index) => index + 1);
  let tail = '';
  let recent: Array<{ page: number; start: number; end: number; offset: number }> = [];
  let previousPage = 0;
  for (const pageNumber of pages) {
    if (signal.aborted) return exact;
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();
    if (previousPage !== pageNumber - 1) {
      tail = '';
      recent = [];
    }
    previousPage = pageNumber;
    const pageSource = content.items.map((item) => 'str' in item ? item.str + (item.hasEOL ? '\n' : '') : '').join('');
    const pageText = normalizeEvidence(pageSource);
    const combined = tail + pageText;
    recent.push({ page: pageNumber, start: tail.length, end: combined.length, offset: 0 });
    const start = combined.indexOf(needle);
    if (start >= 0) {
      const end = start + needle.length;
      for (const piece of recent) {
        const first = Math.max(start, piece.start);
        const last = Math.min(end, piece.end);
        if (first < last) matches.set(piece.page, {
          start: first - piece.start + piece.offset,
          end: last - piece.start + piece.offset,
        });
      }
      return exact;
    }
    const candidate = findPartialEvidence(pageSource, partialQuote);
    if (candidate) {
      const comparison = bestPartial ? comparePartialEvidence(candidate, bestPartial) : 1;
      if (comparison > 0) bestPartial = { ...candidate, page: pageNumber };
      else if (comparison === 0 && bestPartial) bestPartial.ambiguous = true;
    }
    const trim = Math.max(0, combined.length - needle.length + 1);
    tail = combined.slice(trim);
    recent = recent.filter((piece) => piece.end > trim).map((piece) => ({
      page: piece.page,
      start: Math.max(0, piece.start - trim),
      end: piece.end - trim,
      offset: piece.offset + Math.max(0, trim - piece.start),
    }));
  }
  if (!bestPartial || bestPartial.ambiguous) return exact;
  const { page, start, end } = bestPartial;
  matches.set(page, { start, end });
  return { matches, partial: true };
}

function drawEvidence(layer: TextLayer, overlay: HTMLElement, match: EvidenceRange) {
  const origin = overlay.getBoundingClientRect();
  const range = document.createRange();
  let offset = 0;
  for (const [index, text] of layer.textContentItemsStr.entries()) {
    const length = normalizeEvidence(text).length;
    const start = Math.max(0, match.start - offset);
    const end = Math.min(length, match.end - offset);
    offset += length;
    const node = layer.textDivs[index]?.firstChild;
    if (start >= end || node?.nodeType !== Node.TEXT_NODE) continue;
    const offsets = evidenceOffsets(text);
    range.setStart(node, offsets[start].start);
    range.setEnd(node, offsets[end - 1].end);
    for (const box of range.getClientRects()) {
      if (!box.width || !box.height) continue;
      const rect = document.createElement('div');
      rect.style.cssText = `left:${box.left - origin.left}px;top:${box.top - origin.top}px;width:${box.width}px;height:${box.height}px`;
      overlay.append(rect);
    }
  }
  return overlay.firstElementChild;
}

function ScrollablePdf({ pdf }: { pdf: PDFDocumentProxy }) {
  const container = useRef<HTMLDivElement>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const controller = new AbortController();
    let dispose: (() => void) | undefined;
    const open = async () => {
      try {
        const { EventBus, PDFViewer } = await import('pdfjs-dist/web/pdf_viewer.mjs');
        if (controller.signal.aborted) return;
        const eventBus = new EventBus();
        const options = {
          container: element,
          eventBus,
          annotationMode: AnnotationMode.DISABLE,
          enableAutoLinking: false,
          abortSignal: controller.signal,
        };
        const viewer = new PDFViewer(options);
        const fitWidth = () => {
          if (viewer.currentScaleValue) viewer.currentScaleValue = 'page-width';
        };
        eventBus.on('pagesinit', () => { viewer.currentScaleValue = 'page-width'; }, { signal: controller.signal });
        eventBus.on('pagechanging', ({ pageNumber }: { pageNumber: number }) => setCurrentPage(pageNumber),
          { signal: controller.signal });
        const observer = new ResizeObserver(fitWidth);
        observer.observe(element);
        dispose = () => { observer.disconnect(); viewer.setDocument(null); };
        viewer.setDocument(pdf);
        await viewer.firstPagePromise;
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    };
    void open();
    return () => {
      dispose?.();
      controller.abort();
    };
  }, [pdf]);

  return <>
    {failed && <p className="document-viewer-message" role="alert">This PDF could not be previewed. Download the original to open it.</p>}
    <div className="document-viewer-toolbar"><span>Page {currentPage} of {pdf.numPages}</span></div>
    <div className="document-viewer-scroll-frame">
      <div ref={container} className="document-viewer-scroll document-viewer-continuous" tabIndex={0} aria-label="PDF document">
        <div className="pdfViewer" />
      </div>
    </div>
  </>;
}

export default function PdfDocumentPane({ file, evidence }: { file: Blob; evidence?: DocumentEvidence }) {
  const [opened, setOpened] = useState<{ pdf: PDFDocumentProxy; pageNumber: number } & LocatedEvidence>();
  const [width, setWidth] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [pageError, setPageError] = useState('');
  const scroll = useRef<HTMLDivElement>(null);
  const paper = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    let task: ReturnType<typeof getDocument> | undefined;
    const load = async () => {
      try {
        const data = await file.arrayBuffer();
        if (controller.signal.aborted) return;
        task = getDocument({ data, enableXfa: false, useWasm: false });
        const pdf = await task.promise;
        if (controller.signal.aborted) return;
        const located = evidence ? await locateEvidence(pdf, evidence, controller.signal)
          : { matches: new Map<number, EvidenceRange>(), partial: false };
        if (controller.signal.aborted) return;
        const pageNumber = located.matches.keys().next().value
          ?? evidence?.pages.find((page) => page >= 1 && page <= pdf.numPages) ?? 1;
        setOpened({ pdf, pageNumber, ...located });
      } catch {
        if (!controller.signal.aborted) setLoadError('The PDF could not be opened here. Download the original to inspect it.');
      }
    };
    void load();
    return () => {
      controller.abort();
      if (task) void task.destroy().catch(() => {});
    };
  }, [file, evidence]);

  useEffect(() => {
    const element = scroll.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const sheet = paper.current;
    if (!sheet || !opened || !width || !evidence) return;
    let stopped = false;
    let render: RenderTask | undefined;
    let text: TextLayer | undefined;
    const draw = async () => {
      try {
        const page = await opened.pdf.getPage(opened.pageNumber);
        if (stopped) return;
        const original = page.getViewport({ scale: 1 });
        const scale = Math.min(1.55, Math.max(width - 24, 1) / original.width);
        const viewport = page.getViewport({ scale });
        const pixelRatio = Math.min(window.devicePixelRatio, 2);
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(viewport.width * pixelRatio);
        canvas.height = Math.ceil(viewport.height * pixelRatio);
        canvas.setAttribute('aria-hidden', 'true');
        const highlights = document.createElement('div');
        highlights.className = 'document-viewer-highlights';
        highlights.setAttribute('aria-hidden', 'true');
        const textLayer = document.createElement('div');
        textLayer.className = 'textLayer';
        sheet.style.width = `${viewport.width}px`;
        sheet.style.height = `${viewport.height}px`;
        sheet.style.setProperty('--scale-factor', String(viewport.scale));
        sheet.style.setProperty('--total-scale-factor', String(viewport.scale * page.userUnit));
        sheet.replaceChildren(canvas, highlights, textLayer);
        render = page.render({
          canvas, viewport, annotationMode: AnnotationMode.DISABLE,
          transform: pixelRatio === 1 ? undefined : [pixelRatio, 0, 0, pixelRatio, 0, 0],
        });
        text = new TextLayer({ container: textLayer, viewport, textContentSource: page.streamTextContent() });
        await Promise.all([render.promise, text.render()]);
        if (stopped) return;
        setPageError('');
        const match = opened.matches.get(opened.pageNumber);
        const marker = match && drawEvidence(text, highlights, match);
        if (marker) marker.scrollIntoView({ block: 'center', inline: 'nearest' });
        else if (scroll.current) scroll.current.scrollTop = 0;
      } catch {
        if (!stopped) setPageError('This page could not be rendered. Download the original to inspect it.');
      }
    };
    void draw();
    return () => {
      stopped = true;
      render?.cancel();
      text?.cancel();
    };
  }, [opened, width, evidence]);

  if (opened && !evidence) return <ScrollablePdf pdf={opened.pdf} />;

  return <>
    {opened && <div className="document-viewer-toolbar" aria-label="Cited page">
      <span>Page {opened.pageNumber} of {opened.pdf.numPages}</span>
      {opened.matches.size > 0 && <button type="button" className="document-viewer-action document-viewer-jump"
        onClick={() => paper.current?.querySelector('.document-viewer-highlights > div')?.scrollIntoView({ block: 'center' })}>
        Go to highlight
      </button>}
    </div>}
    {opened && opened.matches.size > 1 && <p className="document-viewer-notice" role="status">
      This quote continues onto another page. The excerpt on this page is highlighted.
    </p>}
    {opened && evidence?.text.trim() && (opened.partial || !opened.matches.size) && <p className="document-viewer-notice" role="status">
      {opened.partial ? 'Partial match. The matching excerpt is highlighted.'
        : 'The cited quote could not be matched to selectable PDF text.'}
    </p>}
    <div className="document-viewer-scroll" tabIndex={0} ref={scroll} aria-label="PDF preview">
      {(loadError || pageError) && <p className="document-viewer-message" role="alert">{loadError || pageError}</p>}
      {!opened && !loadError && <p className="document-viewer-message" role="status">
        {evidence ? 'Locating cited text…' : 'Opening PDF…'}
      </p>}
      {opened && <div className="document-viewer-paper" aria-label={`PDF page ${opened.pageNumber}`} ref={paper} />}
    </div>
  </>;
}
