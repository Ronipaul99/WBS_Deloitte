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

export function savedEvidencePages(section: string): number[] {
  const pages = section.match(/^PDF pages? (\d+(?:\s*,\s*\d+)*)$/i)?.[1];
  return pages ? pages.split(',').map(Number).filter((page) => Number.isSafeInteger(page) && page > 0) : [];
}
