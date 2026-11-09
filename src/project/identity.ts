import { assertWritableStorage } from "./storage-compatibility";
import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import { atomicWrite, hash, safeJoin } from "./paths";
import type { ProjectConfig } from "./types";
import { parseExperienceLedger } from "./experience-store";

interface ProjectIdentity { version: 1; id: string; createdAt: string; migrated: boolean }
const identityPath = (cfg: ProjectConfig) => safeJoin(cfg.output, "knowledge/project-identity.json");

export function parseProjectId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value)) {
    throw new Error("projectId必须为1～128个字母、数字、下划线、点或连字符，且以字母或数字开头");
  }
  return value;
}

function savedIdentity(cfg: ProjectConfig): ProjectIdentity | undefined {
  const file = identityPath(cfg);
  if (!fs.existsSync(file)) return undefined;
  let identity: ProjectIdentity;
  try {
    if (fs.statSync(file).size > 4096) throw new Error("size");
    identity = JSON.parse(fs.readFileSync(file, "utf8")) as ProjectIdentity;
    if (identity.version !== 1 || !parseProjectId(identity.id) || typeof identity.createdAt !== "string" ||
      typeof identity.migrated !== "boolean") throw new Error("shape");
  } catch { throw new Error("项目身份记录损坏；请从备份恢复，不会自动覆盖"); }
  if (cfg.projectId !== undefined && cfg.projectId !== identity.id) throw new Error("配置projectId与输出目录的项目身份不符；不会改写已有记忆");
  return identity;
}

/** Reading identity never creates files. The fallback supports pre-migration data. */
export function projectIdentity(cfg: ProjectConfig): string {
  return savedIdentity(cfg)?.id ?? cfg.projectId ?? hash(cfg.root);
}

/**
 * 在项目锁下首次建立稳定身份，兼容正在迁移的 X v1/v2 账本。
 * @param cfg 已校验的项目配置；已有记忆的身份必须与显式 projectId 或原目录身份一致。
 * @returns 已有或新建的稳定身份，不改写任何旧事件、经验 ID、修订或证据锚点。
 * @throws 账本损坏、混合多个项目或目录身份不符时抛错；不会借迁移覆盖原记录。
 * @remarks Java 对照：应用层初始化协调器，经验对象仍由对应 Repository 做严格校验。
 */
export function initializeProjectIdentity(cfg: ProjectConfig): string {
  assertWritableStorage(cfg.output, cfg.projectId);
  const saved = savedIdentity(cfg);
  if (saved) return saved.id;
  // v3只能由已绑定身份的显式副本升级产生。身份丢失后不能重新随机分配，尤其K账本本身没有project顶层字段。
  for (const relative of ["knowledge/domain.json", "knowledge/experiences.json"]) {
    const file = safeJoin(cfg.output, relative);
    if (!fs.existsSync(file)) continue;
    if (fs.statSync(file).size > 8000000) throw new Error("账本超过身份核对预算");
    const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (value && typeof value === "object" && (value as { version?: unknown }).version === 3) throw new Error("v3必须保留已有项目身份，不能自动重新创建");
  }
  const legacyIds = new Set<string>();
  for (const [relative, key, maxBytes] of [
    ["knowledge/engineering-events.json", "events", 32000000],
    ["knowledge/experiences.json", "revisions", 8000000],
  ] as const) {
    const file = safeJoin(cfg.output, relative);
    if (!fs.existsSync(file)) continue;
    try {
      if (fs.statSync(file).size > maxBytes) throw new Error("size");
      const ledger = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      if (!ledger || typeof ledger !== "object" || !Array.isArray(ledger[key]) ||
        (key === "events" ? ledger.version !== 1 : ledger.version !== 1 && ledger.version !== 2)) throw new Error("shape");
      for (const entry of ledger[key] as Record<string, unknown>[]) {
        const id = parseProjectId(entry.project);
        if (!id) throw new Error("identity");
        legacyIds.add(id);
      }
      if (key === "revisions") {
        // 空账本不决定身份；非空账本仍不能用自己的 project 字段绕过整份结构校验。
        const revisions = ledger.revisions as Record<string, unknown>[];
        parseExperienceLedger(ledger, revisions.length ? String(revisions[0]!.project) : cfg.projectId ?? hash(cfg.root));
      }
    } catch { throw new Error("旧工程记忆记录损坏，无法迁移项目身份；不会覆盖原始记录"); }
  }
  if (legacyIds.size > 1) throw new Error("输出目录包含多个项目身份；请核对原始记录后迁移");
  const legacy = [...legacyIds][0];
  if (legacy && legacy !== (cfg.projectId ?? hash(cfg.root))) {
    throw new Error("旧记忆身份与目录不符；请在原目录索引完成迁移，或显式配置原记录的projectId");
  }
  const identity: ProjectIdentity = { version: 1, id: legacy ?? cfg.projectId ?? randomUUID(),
    createdAt: new Date().toISOString(), migrated: legacy !== undefined };
  atomicWrite(identityPath(cfg), JSON.stringify(identity, null, 2));
  return identity.id;
}
