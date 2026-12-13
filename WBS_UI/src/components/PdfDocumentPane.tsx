import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import {
  AnnotationMode, GlobalWorkerOptions, TextLayer, getDocument,
  type PDFDocumentProxy, type RenderTask,
} from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?worker&url';
import 'pdfjs-dist/web/pdf_viewer.css';
import { evidenceOffsets, normalizeEvidence } from '../services/evidenceText';
import type { DocumentEvidence } from './DocumentViewer';

GlobalWorkerOptions.workerSrc = workerUrl;

interface MatchRange { start: number; end: number }
type Matches = Map<number, MatchRange>;

async function locateEvidence(
  pdf: PDFDocumentProxy, evidence: DocumentEvidence, signal: AbortSignal,
): Promise<Matches> {
  const needle = normalizeEvidence(evidence.text);
  const matches: Matches = new Map();
  if (!needle) return matches;
  const cited = [...new Set(evidence.pages.filter((page) => page >= 1 && page <= pdf.numPages))].sort((a, b) => a - b);
  const pages = cited.length ? cited : Array.from({ length: pdf.numPages }, (_, index) => index + 1);
  let tail = '';
  let recent: Array<{ page: number; start: number; end: number; offset: number }> = [];
  let previousPage = 0;
  for (const pageNumber of pages) {
    if (signal.aborted) return matches;
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();
    if (previousPage !== pageNumber - 1) {
      tail = '';
      recent = [];
    }
    previousPage = pageNumber;
    const pageText = normalizeEvidence(content.items.map((item) => 'str' in item ? item.str : '').join(''));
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
      return matches;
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
  return matches;
}

function drawEvidence(layer: TextLayer, overlay: HTMLElement, match: MatchRange) {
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

export default function PdfDocumentPane({ file, evidence }: { file: Blob; evidence?: DocumentEvidence }) {
  const [opened, setOpened] = useState<{ pdf: PDFDocumentProxy; matches: Matches }>();
  const [pageNumber, setPageNumber] = useState(1);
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
        const matches = evidence ? await locateEvidence(pdf, evidence, controller.signal) : new Map();
        if (controller.signal.aborted) return;
        const firstCitation = evidence?.pages.find((page) => page >= 1 && page <= pdf.numPages);
        setPageNumber(matches.keys().next().value ?? firstCitation ?? 1);
        setOpened({ pdf, matches });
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
    if (!sheet || !opened || !width) return;
    let stopped = false;
    let render: RenderTask | undefined;
    let text: TextLayer | undefined;
    const draw = async () => {
      try {
        const page = await opened.pdf.getPage(pageNumber);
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
        const match = opened.matches.get(pageNumber);
        const marker = match && drawEvidence(text, highlights, match);
        if (marker) marker.scrollIntoView({ block: 'center', inline: 'nearest' });
        else if (scroll.current) scroll.current.scrollTop = 0;
      } catch {
        if (!stopped) setPageError('This page could not be rendered. Try another page or download the original.');
      }
    };
    void draw();
    return () => {
      stopped = true;
      render?.cancel();
      text?.cancel();
    };
  }, [opened, pageNumber, width]);

  const goToPage = (page: number) => {
    setPageError('');
    setPageNumber(page);
  };
  const firstMatch = opened?.matches.keys().next().value;

  return <>
    {opened && <div className="document-viewer-toolbar" aria-label="Page controls">
      <button type="button" className="document-viewer-action" aria-label="Previous page" disabled={pageNumber === 1}
        onClick={() => goToPage(pageNumber - 1)}><ChevronLeft size={17} /></button>
      <label>Page <input type="number" min={1} max={opened.pdf.numPages} value={pageNumber}
        onChange={(event) => {
          const value = event.target.valueAsNumber;
          if (Number.isInteger(value) && value >= 1 && value <= opened.pdf.numPages) goToPage(value);
        }} /> of {opened.pdf.numPages}</label>
      <button type="button" className="document-viewer-action" aria-label="Next page" disabled={pageNumber === opened.pdf.numPages}
        onClick={() => goToPage(pageNumber + 1)}><ChevronRight size={17} /></button>
      {firstMatch !== undefined && <button type="button" className="document-viewer-action document-viewer-jump"
        onClick={() => {
          if (pageNumber === firstMatch) paper.current?.querySelector('.document-viewer-highlights > div')?.scrollIntoView({ block: 'center' });
          else goToPage(firstMatch);
        }}>Go to highlight</button>}
    </div>}
    {opened && evidence && !opened.matches.size && <p className="document-viewer-notice" role="status">
      The cited quote could not be matched to selectable PDF text.
    </p>}
    <div className="document-viewer-scroll" tabIndex={0} ref={scroll} aria-label="PDF preview">
      {(loadError || pageError) && <p className="document-viewer-message" role="alert">{loadError || pageError}</p>}
      {!opened && !loadError && <p className="document-viewer-message" role="status">
        {evidence ? 'Locating cited text…' : 'Opening PDF…'}
      </p>}
      {opened && <div className="document-viewer-paper" aria-label={`PDF page ${pageNumber}`} ref={paper} />}
    </div>
  </>;
}
