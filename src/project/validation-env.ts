import type { ProjectConfig } from "./types";

// Deliberately omit HOME, user profiles, cloud credentials, proxy settings and
// runtime injection variables. This is environment minimization, not a sandbox.
const DEFAULTS = ["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR",
  "LANG", "LC_ALL", "LC_CTYPE", "TZ", "JAVA_HOME", "JDK_HOME", "DOTNET_ROOT"];
const FORBIDDEN = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|PROXY|AUTH|^GIT_|^SSH_|^NPM_CONFIG_|^NODE_|^PYTHON|^RUBY|^PERL|^LD_|^DYLD_|^JAVA_TOOL_OPTIONS$|^JDK_JAVA_OPTIONS$|^MAVEN_OPTS$|^GRADLE_OPTS$|^BASH_ENV$|^ENV$/i;

export function validationEnvironment(cfg: ProjectConfig, extra: string[] = [], parent = process.env): NodeJS.ProcessEnv {
  const protectedNames = new Set<string>();
  const protect = (name?: string) => { if (name) protectedNames.add(name.toUpperCase()); };
  for (const ai of [cfg.ai, ...Object.values(cfg.models ?? {}), cfg.rag?.embedding]) {
    if (!ai) continue;
    if ("apiKeyEnv" in ai) protect(ai.apiKeyEnv);
    if ("proxyEnv" in ai) protect(ai.proxyEnv);
    if ("noProxyEnv" in ai) protect(ai.noProxyEnv);
  }
  protect(cfg.server?.tokenEnv); protect(cfg.sync?.proxyEnv);
  for (const service of cfg.knowledgeServices ?? []) { protect(service.apiKeyEnv); protect(service.proxyEnv); protect(service.noProxyEnv); }
  if (extra.some((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || FORBIDDEN.test(name) || protectedNames.has(name.toUpperCase()))) {
    throw new Error("validation.allowEnv包含凭证、代理、运行时注入或保留的环境变量名");
  }
  const allowed = new Set([...DEFAULTS, ...extra].map((s) => s.toUpperCase()));
  return Object.fromEntries(Object.entries(parent).filter(([key, value]) => value !== undefined &&
    allowed.has(key.toUpperCase()) && !FORBIDDEN.test(key) && !protectedNames.has(key.toUpperCase())));
}
