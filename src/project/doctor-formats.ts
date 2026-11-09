/**
 * 环境诊断只读检查固定权威文件和常见派生格式，不创建索引或 SQLite 连接。
 * native parser 负责完整账本约束；这里报告“可解释格式”，不伪造源码当前性与业务正确性。
 */
import * as fs from "node:fs";
import { readCacheFile } from "./cache-storage";
import { parseKnowledgeLedger } from "./domain-store";
import { parseExperienceLedger } from "./experience-store";
import { parseEventLedger } from "./events";
import {parseTermLedger} from "./term-validation";
import { safeJoin } from "./paths";
import { STORAGE_FORMATS } from "./storage-compatibility";
import type { ProjectConfig } from "./types";
import type { DoctorFormatCheck } from "./doctor-types";

/** 固定路径，调用者不能传任意 JSON 路径让诊断器读取磁盘。 */
export function inspectDoctorFormats(cfg: ProjectConfig, projectId: string | null) {
  const rows: DoctorFormatCheck[] = [];
  let bytesRead = 0, filesRead = 0;
  const paths = [
    { path: "knowledge/domain.json", family: "knowledge-ledger", authority: "authoritative", max: 8000000 },
    { path: "knowledge/experiences.json", family: "experience-ledger", authority: "authoritative", max: 8000000 },
    { path: "knowledge/engineering-events.json", family: "event-ledger", authority: "authoritative", max: 32000000 },
    { path: "knowledge/terms.json", family: "term-ledger", authority: "authoritative", max: 8000000 },
    { path: "index.json", family: "source-index", authority: "derived", max: Math.min(cfg.maxIndexBytes, 32000000) },
    { path: "graph/code-graph.json", family: "code-graph", authority: "derived", max: 16000000 },
  ] as const;
  for (const entry of paths) {
    const row: DoctorFormatCheck = { id: `format:${entry.family}`, path: entry.path, family: entry.family, authority: entry.authority,
      status: "missing", reason: "not-created", fileVersion: null, sha256: null };
    rows.push(row);
    try {
      // 为前后两次读取一起预留容量，不让“复核”绕过累计预算。
      const file = readCacheFile(cfg.output, entry.path, Math.min(entry.max, Math.floor((64000000 - bytesRead) / 2)));
      if (fs.lstatSync(safeJoin(cfg.output, entry.path)).nlink !== 1) throw new Error("hardlink");
      bytesRead += file.bytes.length; filesRead++; row.sha256 = file.hash;
      const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.bytes));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("shape");
      const value = raw as Record<string, unknown>;
      row.fileVersion = Number.isSafeInteger(value.version) ? value.version as number : null;
      const support = STORAGE_FORMATS.find(item => item.family === entry.family)!;
      if (row.fileVersion === null || !support.read.includes(row.fileVersion)) {
        row.status = entry.authority === "derived" ? "rebuild-needed" : "unsupported"; row.reason = "unknown-data-version"; continue;
      }
      if (entry.family === "knowledge-ledger") { if (value.version === 3 && !projectId) throw new Error("identity"); parseKnowledgeLedger(raw, projectId ?? undefined); }
      if(entry.family==="term-ledger"){if(!projectId)throw new Error("identity");parseTermLedger(raw,projectId);}
      if (entry.family === "experience-ledger") {
        if (!projectId) throw new Error("identity"); parseExperienceLedger(raw, projectId);
      }
      if (entry.family === "event-ledger") {
        if (!projectId) throw new Error("identity"); parseEventLedger(raw, projectId);
      }
      if (entry.family === "source-index" && (value.root !== cfg.root || value.projectId !== undefined && value.projectId !== projectId ||
        !Array.isArray(value.files) || !Array.isArray(value.repositories) || !Array.isArray(value.omissions))) throw new Error("index-shape");
      if (entry.family === "code-graph" && (!Array.isArray(value.nodes) || !Array.isArray(value.edges) || !value.coverage)) throw new Error("graph-shape");
      row.status = "ok"; row.reason = entry.authority === "authoritative" ? "native-format-validated" : "format-readable-live-baseline-not-checked";
      if (readCacheFile(cfg.output, entry.path, file.bytes.length).hash !== file.hash) throw new Error("changed");
      bytesRead += file.bytes.length; filesRead++;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      row.status = entry.authority === "derived" ? "rebuild-needed" : "invalid";
      row.reason = "file-unreadable-invalid-or-over-budget";
    }
  }
  // 只报告存在，WAL 中的 user_version 可能比主库更新，因此不直接读 SQLite 头冒充有效版本。
  for (const relative of ["rag/vectors.sqlite", "rag/vectors.sqlite-wal", "rag/vectors.sqlite-shm"]) {
    const row: DoctorFormatCheck = { id: `metadata:${relative}`, path: relative, family: "vector-sqlite", authority: "derived",
      fileVersion: null, sha256: null, status: "missing", reason: "not-created" };
    rows.push(row);
    try {
      const stat = fs.lstatSync(safeJoin(cfg.output, relative));
      row.status = stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 ? "not-probed" : "invalid";
      row.reason = row.status === "not-probed" ? "database-internal-version-not-opened" : "database-path-invalid";
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") { row.status = "invalid"; row.reason = "database-path-unreadable"; } }
  }
  return { rows, filesRead, bytesRead };
}
