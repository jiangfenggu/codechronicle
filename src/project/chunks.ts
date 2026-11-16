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

/** 同一索引对象的分块结果；逐文件记录分块所依赖的全部输入，原地修改索引后不会误用旧分块。 */
interface ChunkMemo { files: SourceFile[]; ids: string[]; texts: string[]; hashes: string[]; chunks: readonly SourceChunk[]; oversizedLines: number }
const chunkMemo = new WeakMap<ProjectIndex, ChunkMemo>();

function splitChunks(index: ProjectIndex): { chunks: SourceChunk[]; oversizedLines: number } {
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

/**
 * Whole-line excerpts keep every displayed location and quote independently checkable.
 *
 * 同一个索引对象在一次任务里会被检索多轮（计划、补读、重试），分块结果按索引对象复用。
 * 返回的 chunks 数组和其中的片段对象都被冻结并在多次调用间共享：调用方只能读取或复制，
 * 不能原地排序、增删或改写片段（需要调整时用展开语法复制，现有调用方都是这样做的）。
 * 复用前逐文件核对对象、ID、正文和摘要——片段内容与片段 ID 只依赖这几项——任一变化都重新分块。
 */
export function sourceChunks(index: ProjectIndex): { chunks: SourceChunk[]; oversizedLines: number } {
  const memo = chunkMemo.get(index);
  if (memo && memo.files.length === index.files.length && index.files.every((file, i) =>
    file === memo.files[i] && file.id === memo.ids[i] && file.text === memo.texts[i] && file.hash === memo.hashes[i])) {
    return { chunks: memo.chunks as SourceChunk[], oversizedLines: memo.oversizedLines };
  }
  const built = splitChunks(index);
  for (const chunk of built.chunks) Object.freeze(chunk);
  Object.freeze(built.chunks);
  chunkMemo.set(index, { files: [...index.files], ids: index.files.map((file) => file.id), texts: index.files.map((file) => file.text),
    hashes: index.files.map((file) => file.hash), chunks: built.chunks, oversizedLines: built.oversizedLines });
  return built;
}

export interface RankedChunk {
  chunk: SourceChunk; score: number; reason: string;
  /** 计划关键词的原文命中：rarest 是命中的最稀有关键词的权重，total 是全部命中关键词的加分之和。 */
  keyword?: { rarest: number; total: number };
}

/** 某个词在各片段中的出现次数；docs 按片段下标升序，与 freqs 一一对应。 */
interface Posting { docs: number[]; freqs: number[] }
/** 词法统计：片段词数、平均词数、路径词，以及（部分或全部）词的倒排表。 */
interface LexicalStats { lengths: number[]; average: number; pathWords: Set<string>[]; postings: Map<string, Posting> }
/** 只为 sourceChunks 返回的冻结数组保存完整倒排表；普通数组可能被调用方修改，不缓存。 */
const lexicalMemo = new WeakMap<readonly SourceChunk[], LexicalStats>();

/**
 * 统计片段的词频。
 * @param chunks 待统计的片段。
 * @param only 只统计这些词；省略时统计全部词，用于可复用的完整倒排表。
 * @returns 与原逐片段统计相同的词数、平均词数和路径词。
 */
function lexicalStats(chunks: readonly SourceChunk[], only?: Set<string>): LexicalStats {
  const lengths: number[] = [], pathWords: Set<string>[] = [], postings = new Map<string, Posting>();
  const pathCache = new Map<string, Set<string>>();
  let total = 0;
  for (let doc = 0; doc < chunks.length; doc++) {
    const chunk = chunks[doc]!, tokens = terms(chunk.text), counts = new Map<string, number>();
    for (const word of tokens) if (!only || only.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
    for (const [word, frequency] of counts) {
      let posting = postings.get(word);
      if (!posting) postings.set(word, posting = { docs: [], freqs: [] });
      posting.docs.push(doc); posting.freqs.push(frequency);
    }
    lengths.push(tokens.length); total += tokens.length;
    let words = pathCache.get(chunk.file.id);
    if (!words) pathCache.set(chunk.file.id, words = new Set(terms(chunk.file.id)));
    pathWords.push(words);
  }
  return { lengths, average: total / Math.max(1, chunks.length) || 1, pathWords, postings };
}

/**
 * 给包含检索关键词原文的片段加分，并重新排序。
 *
 * BM25 分词会把 `acquireLock`、`config-check` 这类标识符拆成常见词，命中面很宽；
 * 而模型在计划阶段给出的标识符通常就是源码里的原文。这里按“整个关键词是否作为子串出现”
 * （不区分大小写）额外加分，分值按该关键词在全部片段中的稀有程度计算，随处可见的词几乎不加分。
 * 只调整排序：不改变可读取范围、证据集合或记忆资格。
 * @param ranked lexicalChunks 的结果；不会被修改。
 * @param keywords 计划阶段给出的关键词；短于 3 个字符的忽略。
 * @returns 新的排序；没有可用关键词时原样返回 ranked。
 */
export function boostExactTerms(ranked: RankedChunk[], keywords: readonly string[]): RankedChunk[] {
  const wanted = [...new Set(keywords.map((word) => word.toLowerCase()).filter((word) => word.length >= 3))];
  if (!wanted.length || !ranked.length) return ranked;
  const texts = ranked.map((item) => `${item.chunk.file.id}\n${item.chunk.text}`.toLowerCase());
  const bonus = new Float64Array(ranked.length), rarest = new Float64Array(ranked.length);
  for (const word of wanted) {
    const hits: number[] = [];
    for (let i = 0; i < texts.length; i++) if (texts[i]!.includes(word)) hits.push(i);
    if (!hits.length) continue;
    // 与 BM25 相同形式的逆文档频率；乘 4 使一个稀有标识符的原文命中约等于两个路径词命中。
    const idf = Math.log(1 + (ranked.length - hits.length + 0.5) / (hits.length + 0.5));
    for (const i of hits) { bonus[i]! += 4 * idf; if (idf > rarest[i]!) rarest[i] = idf; }
  }
  return ranked.map((item, i) => bonus[i]! > 0
    ? { ...item, score: item.score + bonus[i]!, reason: "bm25+keyword", keyword: { rarest: rarest[i]!, total: bonus[i]! } } : item)
    .sort((a, b) => b.score - a.score || a.chunk.file.id.localeCompare(b.chunk.file.id) || a.chunk.startLine - b.chunk.startLine);
}

/**
 * BM25 over actual term frequency and document length; scores are relevance, not confidence.
 *
 * 对 sourceChunks 返回的共享数组，首次查询建立完整倒排表，后续查询只访问查询词的倒排项；
 * 其他数组只统计查询词。两条路径按相同的词序和算式累加，得分与排序和逐片段计算一致。
 */
export function lexicalChunks(chunks: SourceChunk[], query: string): RankedChunk[] {
  const words = new Set(terms(query));
  let stats: LexicalStats;
  if (Object.isFrozen(chunks)) {
    stats = lexicalMemo.get(chunks) ?? lexicalStats(chunks);
    lexicalMemo.set(chunks, stats);
  } else stats = lexicalStats(chunks, words);
  const { lengths, average, pathWords, postings } = stats;
  const scores = new Float64Array(chunks.length);
  for (const word of words) {
    const posting = postings.get(word), df = posting?.docs.length ?? 0;
    const idf = Math.log(1 + (chunks.length - df + 0.5) / (df + 0.5));
    if (posting) {
      for (let i = 0; i < posting.docs.length; i++) {
        const doc = posting.docs[i]!, frequency = posting.freqs[i]!;
        scores[doc]! += idf * frequency * 2.2 / (frequency + 1.2 * (0.25 + 0.75 * lengths[doc]! / average));
      }
    }
    for (let doc = 0; doc < chunks.length; doc++) if (pathWords[doc]!.has(word)) scores[doc]! += 2 * idf;
  }
  return chunks.map((chunk, doc) => ({ chunk, score: scores[doc]!, reason: scores[doc]! > 0 ? "bm25" : "fallback" }))
    .sort((a, b) => b.score - a.score || a.chunk.file.id.localeCompare(b.chunk.file.id) || a.chunk.startLine - b.chunk.startLine);
}
