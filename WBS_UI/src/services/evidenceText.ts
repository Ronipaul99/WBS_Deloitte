const typography: Record<string, string> = {
  '‘': "'", '’': "'", '“': '"', '”': '"', '‐': '-', '‑': '-', '–': '-', '—': '-',
};

function normalizedCharacter(character: string): string {
  return (typography[character] ?? character.normalize('NFKC'))
    .toLowerCase().replace(/[\s\u00AD\u200B]/gu, '');
}

export function normalizeEvidence(text: string): string {
  return Array.from(text, normalizedCharacter).join('');
}

export function evidenceOffsets(text: string): Array<{ start: number; end: number }> {
  const offsets: Array<{ start: number; end: number }> = [];
  let start = 0;
  for (const character of text) {
    const end = start + character.length;
    const length = normalizedCharacter(character).length;
    for (let index = 0; index < length; index++) offsets.push({ start, end });
    start = end;
  }
  return offsets;
}

export interface EvidenceRange { start: number; end: number }

interface EvidenceWord extends EvidenceRange { value: string }
export interface PartialEvidenceMatch extends EvidenceRange { words: number; ambiguous: boolean }

function evidenceWords(text: string): EvidenceWord[] {
  const words: EvidenceWord[] = [];
  let offset = 0;
  let cursor = 0;
  for (const match of text.matchAll(/[\p{L}\p{N}\p{M}]+/gu)) {
    offset += normalizeEvidence(text.slice(cursor, match.index)).length;
    const value = normalizeEvidence(match[0]);
    cursor = match.index + match[0].length;
    words.push({ value, start: offset, end: offset + value.length });
    offset += value.length;
  }
  return words;
}

export function preparePartialEvidence(quote: string) {
  const words = evidenceWords(quote);
  const indices = new Map<string, number[]>();
  words.forEach(({ value }, index) => {
    const positions = indices.get(value) ?? [];
    positions.push(index);
    indices.set(value, positions);
  });
  return { indices, minimumWords: Math.min(12, Math.max(4, Math.ceil(words.length / 3))) };
}

export function comparePartialEvidence(left: PartialEvidenceMatch, right: PartialEvidenceMatch): number {
  return left.words - right.words || (left.end - left.start) - (right.end - right.start);
}

export function findPartialEvidence(
  source: string, quote: ReturnType<typeof preparePartialEvidence>,
): PartialEvidenceMatch | undefined {
  const words = evidenceWords(source);
  let previous = new Map<number, number>();
  let best: PartialEvidenceMatch | undefined;
  for (const [index, word] of words.entries()) {
    const current = new Map<number, number>();
    for (const position of quote.indices.get(word.value) ?? []) {
      const length = (previous.get(position - 1) ?? 0) + 1;
      current.set(position, length);
      if (length < quote.minimumWords) continue;
      const start = words[index - length + 1].start;
      if (word.end - start < 24) continue;
      const candidate = { start, end: word.end, words: length, ambiguous: false };
      const comparison = best ? comparePartialEvidence(candidate, best) : 1;
      if (comparison > 0) best = candidate;
      else if (comparison === 0 && best && best.start !== start) best.ambiguous = true;
    }
    previous = current;
  }
  return best;
}

export function findEvidenceExcerpt(source: string, quote: string): (EvidenceRange & { partial: boolean }) | undefined {
  const needle = normalizeEvidence(quote);
  if (!needle) return;
  const index = normalizeEvidence(source).indexOf(needle);
  const match = index >= 0 ? { start: index, end: index + needle.length, ambiguous: false }
    : findPartialEvidence(source, preparePartialEvidence(quote));
  if (!match || match.ambiguous) return;
  const offsets = evidenceOffsets(source);
  return { start: offsets[match.start].start, end: offsets[match.end - 1].end, partial: index < 0 };
}

export function savedEvidencePages(section: string): number[] {
  const pages = section.match(/^PDF pages? (\d+(?:\s*,\s*\d+)*)$/i)?.[1];
  return pages ? pages.split(',').map(Number).filter((page) => Number.isSafeInteger(page) && page > 0) : [];
}
