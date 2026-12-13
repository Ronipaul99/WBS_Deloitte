import { useEffect, useRef, useState } from 'react';
import DOMPurify from 'dompurify';
import mammoth from 'mammoth';
import { findEvidenceExcerpt } from '../services/evidenceText';

type PreviewStatus = 'loading' | 'ready' | 'exact' | 'partial' | 'unmatched' | 'failed';
const textBlock = 'p,li,td,th,h1,h2,h3,h4,h5,h6,blockquote';

function highlightExcerpt(content: DocumentFragment, quote: string): 'exact' | 'partial' | 'unmatched' {
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  const pieces: Array<{ node: Text; start: number; end: number }> = [];
  let text = '';
  let previousBlock: Element | null = null;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const block = node.parentElement?.closest(textBlock) ?? null;
    if (block !== previousBlock) text += '\n';
    previousBlock = block;
    const start = text.length;
    text += node.data;
    pieces.push({ node, start, end: text.length });
  }
  const match = findEvidenceExcerpt(text, quote);
  if (!match) return 'unmatched';
  for (const { node, start, end } of pieces) {
    if (match.start >= end || match.end <= start) continue;
    const range = document.createRange();
    range.setStart(node, Math.max(0, match.start - start));
    range.setEnd(node, Math.min(end, match.end) - start);
    range.surroundContents(document.createElement('mark'));
  }
  const marks = content.querySelectorAll('mark');
  const first = marks[0];
  const last = marks[marks.length - 1];
  if (!first || !last) return 'unmatched';
  const excerpt = document.createRange();
  excerpt.setStartBefore(first.closest(textBlock) ?? first);
  excerpt.setEndAfter(last.closest(textBlock) ?? last);
  content.replaceChildren(excerpt.cloneContents());
  return match.partial ? 'partial' : 'exact';
}

export default function WordDocumentPane({ file, quote }: { file: Blob; quote?: string }) {
  const paper = useRef<HTMLElement>(null);
  const [status, setStatus] = useState<PreviewStatus>('loading');

  useEffect(() => {
    let cancelled = false;
    const article = paper.current;
    if (!article) return;
    const load = async () => {
      try {
        const arrayBuffer = await file.arrayBuffer();
        if (cancelled) return;
        const { value } = await mammoth.convertToHtml({ arrayBuffer }, {
          externalFileAccess: false,
          includeEmbeddedStyleMap: false,
          styleMap: ["p[style-name='Title'] => h1:fresh"],
          convertImage: mammoth.images.imgElement(async (image) => {
            if (!/^image\/(png|jpe?g|gif|webp|bmp)$/i.test(image.contentType)) {
              throw new Error('This embedded image format is unavailable in the preview.');
            }
            return { src: `data:${image.contentType};base64,${await image.readAsBase64String()}` };
          }),
        });
        if (cancelled) return;
        const content = DOMPurify.sanitize(value, {
          ALLOWED_TAGS: ['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'br', 'hr', 'strong', 'em',
            's', 'strike', 'sub', 'sup', 'ol', 'ul', 'li', 'table', 'thead', 'tbody', 'tfoot',
            'tr', 'td', 'th', 'img', 'blockquote'],
          ALLOWED_ATTR: ['src', 'alt', 'colspan', 'rowspan', 'start'],
          ALLOW_DATA_ATTR: false,
          ALLOW_ARIA_ATTR: false,
          RETURN_DOM_FRAGMENT: true,
        });
        if (!content || (!content.textContent?.trim() && !content.querySelector('img'))) {
          setStatus('failed');
          return;
        }
        const status = quote === undefined ? 'ready' : highlightExcerpt(content, quote);
        if (status !== 'unmatched') article.replaceChildren(content);
        setStatus(status);
      } catch {
        if (!cancelled) setStatus('failed');
      }
    };
    void load();
    return () => { cancelled = true; article.replaceChildren(); };
  }, [file, quote]);

  const goToHighlight = () => paper.current?.querySelector('mark')?.scrollIntoView({ block: 'center' });
  useEffect(() => {
    if (status === 'exact' || status === 'partial') goToHighlight();
  }, [status]);

  return <>
    {(status === 'exact' || status === 'partial') && <div className="document-viewer-toolbar">
      <button type="button" className="document-viewer-action" onClick={goToHighlight}>Go to highlight</button>
    </div>}
    {status === 'partial' && <p className="document-viewer-notice" role="status">Partial match. The matching excerpt is highlighted.</p>}
    {status === 'unmatched' && <p className="document-viewer-notice" role="status">The cited text could not be matched in this file.</p>}
    <div className="document-viewer-scroll" tabIndex={0} aria-label="Word document">
      {status === 'loading' && <p className="document-viewer-message" role="status">Opening Word document…</p>}
      {status === 'failed' && <p className="document-viewer-message" role="alert">This Word document could not be previewed. Download the original to open it.</p>}
      <article className="document-viewer-word" ref={paper} hidden={status === 'loading' || status === 'failed'} />
    </div>
  </>;
}
