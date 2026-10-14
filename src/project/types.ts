/** Language-neutral evidence. A symbol hint is not a resolved call graph. */
export interface SourceFile {
  id: string;
  repo: string;
  path: string;
  hash: string;
  bytes: number;
  language: string;
  kind: "code" | "build" | "doc" | "config";
  text: string;
  truncated: boolean;
  symbols: { name: string; line: number }[];
  imports: string[];
}

export interface Repository {
  id: string;
  root: string;
  git: boolean;
  head: string | null;
}

export interface HistoryEntry {
  sha: string;
  parents: string[];
  date: string;
  subject: string;
  body: string;
  files: { status: string; path: string; previousPath?: string }[];
  diff: string;
  truncated: boolean;
}

export interface HistoryIndex {
  head: string | null;
  complete: boolean;
  shallow: boolean;
  entries: HistoryEntry[];
  added: number;
  reset: boolean;
}

export interface ProjectIndex {
  version: 1;
  historyPolicy?: string;
  root: string;
  generatedAt: string;
  repositories: Repository[];
  files: SourceFile[];
  history: Record<string, HistoryIndex>;
  omissions: { path: string; reason: string }[];
  reusedFiles: number;
}

export interface CommandSpec {
  command: string;
  args: string[];
  timeoutMs: number;
}

export interface ProjectConfig {
  root: string;
  output: string;
  gitExe: string;
  maxFiles: number;
  maxFileBytes: number;
  maxIndexBytes: number;
  historyBatch: number;
  maxHistory: number;
  maxDiffChars: number;
  contextChars: number;
  maxReadFiles: number;
  exclude: string[];
  ai?: CommandSpec;
  validation: Record<string, CommandSpec[]>;
}

export type Model = (prompt: string) => Promise<string>;
