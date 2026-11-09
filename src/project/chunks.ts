import { hash } from "./paths";
import type { ProjectIndex, SourceFile } from "./types";

export function terms(value: string): string[] {
  const split = value.normalize("NFKC").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  const tokens = split.match(/[a-z0-9]+|[\p{Script=Han}]+/gu) ?? [];
  return tokens.flatMap((token) => /\p{Script=Han}/u.test(token) ?
    token.length < 2 ? [token] : Array.from({ length: token.length - 1 }, (_, i) => token.slice(i, i + 2)) : [token]);
}

export interface SourceChunk {
  id: string;
  file: SourceFile;
  startLine: number;
  endLine: number;
  text: string;
}

/** Whole-line excerpts keep every displayed location and quote independently checkable. */
export function sourceChunks(index: ProjectIndex): { chunks: SourceChunk[]; oversizedLines: number } {
  const chunks: SourceChunk[] = [];
  let oversizedLines = 0;
  for (const file of index.files) {
    const lines = file.text.split(/\r?\n/);
    for (let start = 0; start < lines.length;) {
      if (lines[start]!.length > 8000) { oversizedLines++; start++; continue; }
      let end = start; let size = 0;
      while (end < lines.length && end - start < 80 && lines[end]!.length <= 8000 &&
        (end === start || size + lines[end]!.length + 1 <= 4000)) {
        size += lines[end]!.length + 1; end++;
      }
      const text = lines.slice(start, end).join("\n");
      chunks.push({ id: hash(`${file.id}\n${file.hash}\n${start + 1}\n${end}\n${text}`), file,
        startLine: start + 1, endLine: end, text });
      if (end === lines.length) break;
      start = Math.max(start + 1, end - Math.min(12, Math.floor((end - start) / 4)));
    }
  }
  return { chunks, oversizedLines };
}

export interface RankedChunk { chunk: SourceChunk; score: number; reason: string }

/** BM25 over actual term frequency and document length; scores are relevance, not confidence. */
export function lexicalChunks(chunks: SourceChunk[], query: string): RankedChunk[] {
  const words = new Set(terms(query));
  const docs = chunks.map((chunk) => {
    const tokens = terms(chunk.text); const counts = new Map<string, number>();
    for (const word of tokens) if (words.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
    return { chunk, counts, length: tokens.length, pathWords: new Set(terms(chunk.file.id)) };
  });
  const average = docs.reduce((sum, d) => sum + d.length, 0) / Math.max(1, docs.length) || 1;
  const df = new Map<string, number>();
  for (const doc of docs) for (const word of doc.counts.keys()) df.set(word, (df.get(word) ?? 0) + 1);
  return docs.map(({ chunk, counts, length, pathWords }) => {
    let score = 0;
    for (const word of words) {
      const frequency = counts.get(word) ?? 0;
      const idf = Math.log(1 + (docs.length - (df.get(word) ?? 0) + 0.5) / ((df.get(word) ?? 0) + 0.5));
      score += idf * frequency * 2.2 / (frequency + 1.2 * (0.25 + 0.75 * length / average));
      if (pathWords.has(word)) score += 2 * idf;
    }
    return { chunk, score, reason: score > 0 ? "bm25" : "fallback" };
  }).sort((a, b) => b.score - a.score || a.chunk.file.id.localeCompare(b.chunk.file.id) || a.chunk.startLine - b.chunk.startLine);
}
