/**
 * P3 冲突分类 —— 决定一个冲突文件走哪一层。
 *
 * ★ 设计依据（来自 tools/verify-p3-prereq.sh 的实测）：
 *
 *   1. 索引 stage 的语义（容易搞反，务必记住）：
 *        :1: = base（共同祖先）
 *        :2: = remote（远端）      ← 不是"我的"！
 *        :3: = local（本地 WIP）   ← 才是"我的"
 *      实测 autostash 冲突时文件里的标记是 `<<<<<<< Updated upstream` /
 *      `>>>>>>> Stashed changes`，与普通 merge 冲突的 ours/theirs 相反。
 *
 *   2. 「双方在同一位置各自纯新增」时，git 自己也判冲突（退出码 1）。
 *      但语义上两行完全可以共存 —— 这正是本模块要识别的核心场景。
 *
 * 本模块是纯函数（不调用 git），便于单测。
 */

import type {
  ConflictClass,
  ConflictClassification,
  ConflictSides,
  FileType,
} from "../types";
import { fileLanguageCapabilities, identifyFileLanguage } from "../languages/registry";

// ---------------------------------------------------------------- 行处理

/** 按行切分，统一去掉行尾 \r（避免 CRLF 噪音干扰比较） */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  return text.split(/\r?\n/);
}

/** 比较用的归一化：去首尾空白 */
export function normLine(s: string): string {
  return s.trim();
}

/**
 * 计算 b 相对 a 的纯新增行（出现次数意义下的差集）。
 * 不依赖 diff 算法：统计每行出现次数，b 多出来的部分即为新增。
 */
export function addedLines(a: string[], b: string[]): string[] {
  const countA = new Map<string, number>();
  for (const ln of a) {
    const k = normLine(ln);
    if (k === "") continue;
    countA.set(k, (countA.get(k) ?? 0) + 1);
  }
  const out: string[] = [];
  for (const ln of b) {
    const k = normLine(ln);
    if (k === "") continue;
    const n = countA.get(k) ?? 0;
    if (n > 0) {
      countA.set(k, n - 1);
    } else {
      out.push(k);
    }
  }
  return out;
}

/** 计算 b 相对 a 被删除的行 */
export function removedLines(a: string[], b: string[]): string[] {
  return addedLines(b, a);
}

/**
 * 判断 a 是否"全部包含在" b 里（按出现次数）。
 * 即：a 相对于 b 没有任何删除。
 */
export function isSubsetByCount(a: string[], b: string[]): boolean {
  const countB = new Map<string, number>();
  for (const ln of b) {
    const k = normLine(ln);
    if (k === "") continue;
    countB.set(k, (countB.get(k) ?? 0) + 1);
  }
  const countA = new Map<string, number>();
  for (const ln of a) {
    const k = normLine(ln);
    if (k === "") continue;
    countA.set(k, (countA.get(k) ?? 0) + 1);
  }
  for (const [k, n] of countA) {
    if ((countB.get(k) ?? 0) < n) return false;
  }
  return true;
}

/** 行集合是否完全相同（忽略顺序、忽略空行、忽略首尾空白） */
export function sameLineSet(a: string[], b: string[]): boolean {
  const setA = new Set(a.map(normLine).filter((x) => x !== ""));
  const setB = new Set(b.map(normLine).filter((x) => x !== ""));
  if (setA.size !== setB.size) return false;
  for (const x of setA) if (!setB.has(x)) return false;
  return true;
}

// ---------------------------------------------------------------- 文件类型

/**
 * 按真实文件名选择冲突策略，识别某种语言不会授予自动合并能力。
 * @param path 单个文件名或路径，仅作为数据查询固定注册表。
 * @returns 既有专用类型、保守 code/text，或未知 other。
 * @throws 非法文件名由语言注册表拒绝。
 * @remarks Java 对照：策略枚举选择器；Java 声明检查只匹配 .java。
 */
export function fileTypeOf(path: string): FileType {
  const p = path.replace(/\\/g, "/");
  const base = p.split("/").pop() ?? "";
  const low = base.toLowerCase();

  if (low === "pom.xml") return "pom";
  if (low.endsWith(".java")) return "java";
  if (low.endsWith(".xml")) return "xml";
  if (low.endsWith(".sql")) return "sql";
  if (low.endsWith(".yml") || low.endsWith(".yaml")) return "yml";
  if (low === ".gitignore" || low === ".gitattributes") return "gitignore";
  if (/\.(sh|bash|zsh|cmd|bat|ps1|psm1|psd1)$/.test(low)) return "script";
  if (low.endsWith(".properties")) {
    // i18n 资源包 vs 普通配置
    if (/messages?|i18n|locale|_zh|_en|lang/.test(low) || /\/i18n\//.test(p)) return "i18n";
    return "properties";
  }
  const language = identifyFileLanguage(path);
  if (!language.recognized && !language.ambiguous) return "other";
  return ["xml", "json", "yaml", "toml", "ini", "markdown", "rst", "text", "properties", "dockerfile", "makefile"].includes(language.id) ? "text" : "code";
}

/**
 * 顺序无关的文件类型 —— 只有这些才可以走 union（第 2 层）。
 *
 * ★ 只包含实测确认安全的：
 *    .gitignore / .gitattributes  → 行顺序不影响语义
 *    i18n .properties             → 键值对无序
 * 其余一律不走 union（pom.xml 顺序影响依赖解析、yml 顺序敏感、SQL 有顺序）。
 */
export function isUnordered(ft: FileType): boolean {
  return ft === "gitignore" || ft === "i18n";
}

/** 绝不能自动处理的文件类型 */
export function isNeverAuto(ft: FileType): boolean {
  return ft === "pom" || ft === "yml" || ft === "sql" || ft === "script" || ft === "code" || ft === "text";
}

// ---------------------------------------------------------------- 分类

/** 单个文件的大小上限（超过则视为不可解析，避免内存与 AI 成本失控） */
const MAX_FILE_BYTES = 512 * 1024;

/** 判断内容是否像二进制 */
export function looksBinary(text: string): boolean {
  if (text === "") return false;
  const sample = text.slice(0, 4096);
  let ctrl = 0;
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i);
    if (c === 0) return true;
    if (c < 9 || (c > 13 && c < 32)) ctrl++;
  }
  return ctrl / Math.max(sample.length, 1) > 0.10;
}

/**
 * 分类一个冲突文件。
 *
 * 分类优先级（从强到弱）：
 *   F 不可解析 → E 有删除 → B 无序文件 → C 顺序无关 → A 纯新增 → D 语义冲突
 */
/**
 * 判断双方的删除是否发生在【同一位置】。
 *
 * ★ 为什么需要：分类必须区分两种【完全不同的】情况：
 *
 *   情况甲（单方删除）—— 该走人工
 *     base:   a();
 *     remote: （删了 a()）
 *     local:  a();
 *     意图不明（可能是有意删除），需人工确认。
 *
 *   情况乙（双方改写同一行）—— 该交给 AI
 *     base:   return x > 0;
 *     remote: return x != 0;
 *     local:  return x >= 0;
 *     这是语义冲突，最能体现 AI 的价值。
 *
 * 两者都表现为「有删除行」，但性质完全不同。
 *
 * 实测背景：修正前 D-semantic 是【死分类】，第 4 层 AI 永远不会被调用，
 * 因为「任意冲突只有三条路：双方纯新增→A、任一方有删除→E、行集合相同→C」。
 * 修正后 D 变为可达，AI 能参与真正的语义冲突。
 */
export function deletionsOverlap(
  remoteRemoved: string[],
  localRemoved: string[],
): { overlap: boolean; detail: string } {
  if (remoteRemoved.length === 0 || localRemoved.length === 0) {
    return { overlap: false, detail: "仅一方有删除" };
  }
  const r = new Set(remoteRemoved.map(normLine));
  const common = localRemoved.filter((x) => r.has(normLine(x)));
  if (common.length > 0) {
    return {
      overlap: true,
      detail: `双方删除了相同的 ${common.length} 行（${common.slice(0, 2).map((x) => x.slice(0, 30)).join(" / ")}）`,
    };
  }
  return {
    overlap: false,
    detail: `双方删除的是不同内容（远端 ${remoteRemoved.length} 行 / 本地 ${localRemoved.length} 行）`,
  };
}

/**
 * 分类一个冲突文件。
 *
 * 分类优先级（从强到弱）：
 *   F 不可解析 → 敏感文件 → D 双方改写同一处 → E 单方删除/删除不重叠
 *   → B 无序文件 → C 顺序无关 → A 纯新增
 *
 * ★ 关键修正（见 deletionsOverlap 的注释）：
 *   D 必须放在 E 之前判定，否则「双方改写同一行」会被误归入 E，
 *   导致第 4 层 AI 永远不被调用。
 */
export function classifyConflict(sides: ConflictSides): ConflictClassification {
  const ft = fileTypeOf(sides.file);
  const base = splitLines(sides.base);
  const remote = splitLines(sides.remote);
  const local = splitLines(sides.local);

  const remoteAdded = addedLines(base, remote);
  const localAdded = addedLines(base, local);
  const remoteRemoved = removedLines(base, remote);
  const localRemoved = removedLines(base, local);
  const hasDeletion = remoteRemoved.length > 0 || localRemoved.length > 0;

  const mk = (
    cls: ConflictClass,
    layer: 2 | 3 | 4 | 5,
    reason: string,
  ): ConflictClassification => ({
    file: sides.file,
    cls,
    layer,
    reason,
    fileType: ft,
    language: identifyFileLanguage(sides.file),
    hasDeletion,
    remoteAdded,
    localAdded,
  });

  // ---- F：不可解析
  if (sides.remote.length + sides.local.length > MAX_FILE_BYTES) {
    return mk("F-unparsable", 5, "文件过大，不作自动处理");
  }
  if (looksBinary(sides.remote) || looksBinary(sides.local)) {
    return mk("F-unparsable", 5, "内容像二进制，不作自动处理");
  }
  if (ft === "other") {
    return mk("F-unparsable", 5, "文件类型未知，不作自动处理");
  }

  // ---- 绝不能自动的类型：直接跳人工，但仍给出信息
  if (isNeverAuto(ft)) {
    if (ft === "code" || ft === "text") {
      const capability = fileLanguageCapabilities(sides.file);
      return mk("D-semantic", 5, `${capability.language.name} 保留通用文本与Git证据；缺少已验收的冲突结构检查，仅供人工处理`);
    }
    const why =
      ft === "pom" ? "pom.xml 依赖顺序敏感"
      : ft === "yml" ? "yml 配置语义敏感（顺序/缩进影响行为）"
      : ft === "sql" ? "SQL 执行顺序敏感"
      : "脚本语义敏感";
    return mk("D-semantic", 5, `${why}，只出建议`);
  }

  // ---- ★ D：双方都改写了同一处（双方都有删除且删除内容重叠）
  //       这是最需要 AI 判断的场景，必须在 E 之前判。
  if (remoteAdded.length === 0 && localAdded.length === 0) {
    // 都没有新增 → 纯改写/删除场景，交给下面的 E
  } else {
    const ov = deletionsOverlap(remoteRemoved, localRemoved);
    if (ov.overlap && remoteAdded.length > 0 && localAdded.length > 0) {
      return mk(
        "D-semantic",
        4,
        `双方都改写了同一处：${ov.detail}；远端 +${remoteAdded.length} / 本地 +${localAdded.length}，交给 AI 判断`,
      );
    }
  }

  // ---- E：删除情况——绝不自动
  //
  // 到达这里的有两种：
  //   1) 仅单方有删除（另一方没动这块）—— 意图不明
  //   2) 双方都有删除但删的是不同内容 —— 风险高
  if (hasDeletion) {
    const ov = deletionsOverlap(remoteRemoved, localRemoved);
    const which =
      remoteRemoved.length > 0 && localRemoved.length === 0
        ? "仅远端有删除"
        : localRemoved.length > 0 && remoteRemoved.length === 0
          ? "仅本地有删除"
          : `双方都有删除，但${ov.detail}`;
    return mk(
      "E-has-deletion",
      5,
      `${which}（远端删 ${remoteRemoved.length} / 本地删 ${localRemoved.length}），不允许自动合并`,
    );
  }

  // ---- B：顺序无关文件（且双方都无删除，已由上面保证）
  if (isUnordered(ft)) {
    return mk("B-unordered", 2, `${ft} 类型顺序无关，可用 union 合并`);
  }

  // ---- C：双方仅顺序不同（行集合相同）
  if (sameLineSet(remote, local)) {
    return mk("C-reorder", 3, "双方行集合相同，仅顺序不同");
  }

  // ---- A：双方相对 base 都只新增
  const remoteOnlyAdd = isSubsetByCount(base, remote);
  const localOnlyAdd = isSubsetByCount(base, local);
  if (remoteOnlyAdd && localOnlyAdd) {
    return mk(
      "A-pure-add",
      3,
      `双方纯新增（远端 +${remoteAdded.length} / 本地 +${localAdded.length}），可并集合并`,
    );
  }

  // ---- 兜底：理论上不可达（上面已穷尽所有情况）
  return mk(
    "D-semantic",
    4,
    `未归类的冲突（远端 +${remoteAdded.length}/-${remoteRemoved.length}，` +
      `本地 +${localAdded.length}/-${localRemoved.length}），交给 AI`,
  );
}

/**
 * 纯新增场景的并集合并（第 3 层）。
 *
 * ★ 实测发现的严重缺陷（已修复，保留记录防止回退）：
 *   最初用「按行贪心对齐」找插入点，在双方新增【行内容不同】时会错位：
 *     本地加 `void localNew() {`，远端加 `void remoteNew() {`
 *     → 远端那行被插到 localNew 的方法体内部，把代码改坏了。
 *   修复：改为按【锚点索引】找插入点 —— 先算出每行相对 base 的位置，
 *         再以 base 行号为坐标系放置插入内容。
 *
 * ★ 本函数刻意保守：
 *   仅在 A-pure-add / C-reorder 分类下调用，且结果必须通过门禁才会被采用。
 *   无法确定位置时返回 null，让上层降级。
 */
/** 剔除数组末尾的空串（因文本以换行结尾时 splitLines 会产生） */
function trimTrailingEmptyLines(a: string[]): string[] {
  const b = [...a];
  while (b.length > 0 && normLine(b[b.length - 1] as string) === "") b.pop();
  return b;
}

export function unionPureAdd(sides: ConflictSides): string | null {
  const baseAll = splitLines(sides.base);
  const remoteLines = splitLines(sides.remote);
  const localLines = splitLines(sides.local);
  const eol = sides.remote.includes("\r\n") ? "\r\n" : "\n";

  // ★ 统一用「去末尾空行」的 base 作为坐标系，
  //   否则循环边界与 insertionByBaseIndex 内部的长度对不上（实测踩过）。
  const baseLines = trimTrailingEmptyLines(baseAll);

  const remoteIns = insertionByBaseIndex(baseLines, remoteLines);
  const localIns = insertionByBaseIndex(baseLines, localLines);
  if (remoteIns === null || localIns === null) return null;

  const out: string[] = [];
  // base 中出现过的行（保留缩进）—— 这些是结构行，不得去重
  const baseNormSet = new Set(baseLines.map(anchorKey).filter((x) => x !== ""));

  for (let i = 0; i <= baseLines.length; i++) {
    // 同一 base 位置：远端在前、本地在后（顺序固定，保证结果可复现）
    const r = remoteIns.get(i) ?? [];
    const l = localIns.get(i) ?? [];
    for (const ln of r) out.push(ln);

    // ★ 去重只针对「双方新增的完全相同内容」，且不得碰 base 里的结构行。
    //
    // 实测踩过的两个 bug：
    //   1) 无条件去重 → 闭合括号因与远端相同被删 → 方法体嵌套
    //   2) 用 trim 后的 normLine 比较 → 缩进不同的行被误判为相同
    const rNorm = new Set(r.map(anchorKey).filter((x) => x !== ""));
    for (const ln of l) {
      const k = anchorKey(ln);
      if (k !== "" && rNorm.has(k) && !baseNormSet.has(k)) continue;
      out.push(ln);
    }

    if (i < baseLines.length) out.push(baseLines[i] as string);
  }
  return out.join(eol);
}

/**
 * 锚点匹配专用比较：只归一化行尾 \r，【保留缩进】。
 *
 * ★ 为什么不能直接用 normLine（它会 trim）：
 *   实测踩过的 bug —— Java 代码里缩进的 `    }` 被 trim 成 `}`，
 *   于是它错误地匹配上了 base 末尾那个顶层 `}`，
 *   导致合并结果出现「方法体嵌套」（代码被改坏）。
 *   锚点匹配必须区分缩进。
 */
function anchorKey(s: string): string {
  return s.replace(/[\t ]+$/, "");
}

/**
 * 计算 extra 相对 base 的插入块，以 base 行下标为坐标。
 *
 * 返回 Map<baseIndex, lines>：表示「在 base 的第 index 行【之前】插入这些行」。
 * baseIndex == baseLines.length 表示追加到末尾。
 *
 * 返回 null 表示 extra 不是 base 的纯新增（即发生了删除）。
 *
 * ★ 实现方式：以 base 为骨架顺序扫描 extra。
 *   关键：base 的非空行必须按原顺序出现在 extra 中，
 *        两者之间的额外行就是插入块。
 *
 * ★ 末尾空行处理：文本以 \n 结尾时 splitLines 会产生一个末尾空串，
 *   这个空串不代表真实的一行，必须剔除，否则永远匹配不上。
 */
function insertionByBaseIndex(baseLines: string[], extra: string[]): Map<number, string[]> | null {
  const ins = new Map<number, string[]>();

  // 剔除末尾因换行产生的空串（不代表真实行）
  const trimTrailingEmpty = (a: string[]): string[] => {
    const b = [...a];
    while (b.length > 0 && normLine(b[b.length - 1] as string) === "") b.pop();
    return b;
  };
  const baseArr = trimTrailingEmpty(baseLines);
  const extraArr = trimTrailingEmpty(extra);
  // ★ 用 anchorKey（保留缩进）而非 normLine，避免缩进不同的同行被误匹配
  const baseNorm = baseArr.map(anchorKey);

  let bi = 0;
  let pending: string[] = [];
  let blankBuf: string[] = [];

  const pushIns = (idx: number, lines: string[]): void => {
    if (lines.length === 0) return;
    const prev = ins.get(idx) ?? [];
    ins.set(idx, [...prev, ...lines]);
  };

  for (const ln of extraArr) {
    const k = anchorKey(ln);
    // ★ 空行不当锚点。
    //   先缓存：若后续是插入则带上它（保持代码可读的缩进），
    //   若后续是命中锚点则丢弃（它只是分隔符）。
    //   实测踩过：直接把空行塞进 pending 会让插入位置错乱。
    if (k === "") {
      blankBuf.push(ln);
      continue;
    }

    while (bi < baseNorm.length && baseNorm[bi] === "") bi++;

    if (bi < baseNorm.length && baseNorm[bi] === k) {
      pushIns(bi, pending);
      pending = [];
      blankBuf = [];
      bi++;
    } else {
      if (pending.length === 0 && blankBuf.length > 0) pending.push(...blankBuf);
      blankBuf = [];
      pending.push(ln);
    }
  }

  // 收尾：base 剩余必须全为空行；pending 追加到末尾
  while (bi < baseNorm.length) {
    if (baseNorm[bi] !== "") return null;
    bi++;
  }
  pushIns(baseArr.length, pending);
  return ins;
}

/**
 * union 合并（第 2 层）—— 仅用于顺序无关文件。
 * 结果 = 去重后的两边行并集，保持"远端在前、本地新增在后"的稳定顺序。
 */
export function unionMerge(sides: ConflictSides): string {
  const eol = sides.remote.includes("\r\n") ? "\r\n" : "\n";
  const remote = splitLines(sides.remote);
  const local = splitLines(sides.local);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const ln of [...remote, ...local]) {
    const k = normLine(ln);
    if (k === "") {
      // 保留空行，但连续空行折叠
      if (out.length > 0 && normLine(out[out.length - 1] as string) === "") continue;
      out.push(ln);
      continue;
    }
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(ln);
  }
  return out.join(eol);
}
