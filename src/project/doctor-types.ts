/** 诊断报告 DTO：配置存在、工具已探测、服务已就绪和业务验证通过分别表示，不能混为 ready。 */
import type { StorageCompatibility } from "./compatibility-types";

export type DoctorStatus = "ok" | "not-probed" | "unavailable" | "unsupported" | "invalid" | "missing" | "rebuild-needed";

export interface DoctorCheck {
  /** 固定、无凭证的标识；报告不回显可执行路径、服务地址或任意原始错误。 */
  id: string;
  status: DoctorStatus;
  reason: string;
  version?: string;
}

export interface DoctorFormatCheck extends DoctorCheck {
  path: string;
  family: string;
  authority: "authoritative" | "derived";
  fileVersion: number | null;
  sha256: string | null;
}

export interface DoctorReport {
  version: 1;
  kind: "project-doctor";
  status: "ok" | "attention";
  generatedAt: string;
  projectId: string | null;
  runtime: { node: string; platform: string; architecture: string; nodeSupported: boolean; platformValidation: "tested-windows-x64" | "not-yet-validated" };
  checks: DoctorCheck[];
  compatibility: StorageCompatibility;
  formats: DoctorFormatCheck[];
  tools: DoctorCheck[];
  services: DoctorCheck[];
  configured: { modelProtocols: string[]; embedding: boolean; nativeHttp: boolean; semanticProviders: string[]; validationCommands: number };
  observations: { metadataFilesRead: number; metadataBytesRead: number; toolProbes: number; assetStatusProbes: number };
  scope: { nativeWrites: false; sourceExecution: false; generationRequests: false; embeddingRequests: false; toolProbesRequested: boolean; serviceProbesRequested: boolean };
}

export interface DoctorOptions { probeTools?: boolean; probeServices?: boolean }
