# Gitpull

[English](README.md) · **简体中文**

从源码与 Git 历史建立本地知识库，将需求转化为可以先审查、再应用的代码改动。

Gitpull 将当前源码基线与历史证据结合，支持单仓库、多仓库父目录，以及没有 Git 历史的
源码目录。AI 功能通过使用者自行配置的模型适配命令运行。

## 核心能力

| 能力 | 行为 |
| --- | --- |
| 源码索引 | 读取不同语言的 UTF-8 源码、配置和说明，未知扩展按文本处理。 |
| 历史索引 | 增量记录提交关系、消息、文件变化、重命名及有大小限制的 diff。 |
| 知识文档 | 生成确定性的工程总览，也可生成带证据引用的 AI 解释文档。 |
| 项目问答 | 检索相关文件，允许模型补读指定源码范围后再回答。 |
| 需求实现 | 分析需求、读取依据，在独立工作区内生成精确代码编辑。 |
| 审查产物 | 保存 patch、修改理由、基线指纹和配置的验证结果。 |

项目知识流程不修改源工作区，不 fetch、不 push，也不自动应用 patch。代码生成的结果是
待审查产物，不会自动合并。

## 环境要求

- Node.js **22 或更新版本**及 npm。
- Git 已加入 `PATH`，或通过 `gitExe` 配置可执行文件路径。
- `explain`、`ask`、`develop` 需要配置文本模型命令。

`index` 不需要模型、API key 或历史提交。集成测试已在 Windows 上运行；其他操作系统仍需
在使用者环境中验证。部分旧命令及生成消息目前使用中文。

## 快速开始

克隆本仓库后执行：

```sh
npm ci
npm run build
npm run project -- index --root ../my-project --output ../my-project-knowledge
```

将示例路径替换为自己的目录。输出目录必须与源码目录分离，两者不能互相包含。

命令会在输出目录生成 `knowledge.md`、`index.json` 和 `omissions.json`。
缺少历史会被明确标注，不会阻止从当前源码建库。

## 配置

将 [project.config.example.json](project.config.example.json) 复制为 `project.config.json`，
根据自己的环境修改。本机配置已被 Git 忽略。

```json
{
  "root": "../my-project",
  "output": "../my-project-knowledge",
  "gitExe": "git",
  "validation": {}
}
```

配置中的相对路径以配置文件所在目录为基准；命令行路径以当前工作目录为基准。
`--config` 与 `--root`、`--output` 参数组合二选一，不要混用。

### 连接模型

在**本机配置**中添加 `ai`。适配程序必须从标准输入读取提示词，在标准输出中仅返回模型
响应，并在失败时返回非零退出码。

例如，使用另外安装的 Pi CLI：

```json
{
  "ai": {
    "command": "pi",
    "args": ["-p", "--no-tools", "--no-session", "--model", "YOUR_PROVIDER/YOUR_MODEL"],
    "timeoutMs": 180000
  }
}
```

如果 Windows 上安装的是批处理包装器，将 `command` 改为 `pi.cmd`。也可以使用原生可执行
文件，或 `node` 加适配脚本路径。本项目不内置或替使用者选择模型供应商。

密钥请通过适配器自己的凭证存储或环境变量配置，不要写进受版本控制的文件或命令参数。
适配器是受信任的本地进程，应关闭文件和命令工具；独立工作目录不是操作系统沙箱。

### 配置验证

验证命令在生成的工作区内执行。单仓库使用 ID `root`，多仓库使用各自目录名。

```json
{
  "validation": {
    "root": [
      { "command": "node", "args": ["--test"], "timeoutMs": 120000 }
    ]
  }
}
```

命令采用可执行文件和参数数组。请配置适合目标项目的构建、测试命令。
依赖不会自动安装，不要将部署或发布脚本配置为验证命令。

## 常用命令

```sh
# 建立或更新源码、历史索引，不调用模型。
npm run project -- index --config project.config.json

# 生成项目组成及已有演进历史的 AI 解释。
npm run project -- explain --config project.config.json

# 询问当前实现。
npm run project -- ask --config project.config.json --question "项目如何启动？"

# 生成待审查的代码改动。
npm run project -- develop --config project.config.json --requirement "增加筛选功能并补测试"

# 从 UTF-8 文件读取较长的需求。
npm run project -- develop --config project.config.json --requirement-file request.txt

npm run project -- --help
```

命令会刷新当前源码基线并推进历史回填。需求存在阻塞歧义时，结果会列出待确认问题，
不会猜测后继续生成代码。

## 审查产物

```text
output/
  index.json            源码基线与历史证据
  knowledge.md          确定性的工程结构和历史总览
  understanding.md      explain 生成的 AI 解释
  omissions.json        未纳入索引的文件及原因
  curated.md            可选，由使用者维护的补充知识
  answer.md             最近一次问答
  reviews/<run>/
    plan.json           需求分析和补读请求
    proposal.json       精确编辑与证据引用
    manifest.json       状态、基线指纹和验证结果
    review.md           审查说明
    workspace/          独立源码副本
    patches/            按仓库生成的 Git patch
```

patch 相对于本次捕获的源文件，基线可能包含原有未提交修改，并不一定相对于远端分支。
请核对基线与差异后再自行应用。

| 状态 | 含义 |
| --- | --- |
| `ready-for-review` | 已生成改动，且配置的验证成功；仍须人工审查。 |
| `unverified` | 至少一个受影响仓库没有配置验证。 |
| `validation-failed` | 验证失败、无法得出结论，或修改了保存的 patch 之外的内容。 |
| `needs-clarification` | 需求需要补充信息。 |
| `failed` | 执行、证据、路径、编辑或源码基线检查失败。 |

退出码：`0` 表示完成，`1` 表示需要审查或补充信息，`2` 表示配置或执行错误。
对于 `develop`，只有 `ready-for-review` 返回 `0`。

## 能力范围

- 文本索引与编辑不等于对每种语言提供完整语法或语义分析；符号和 import 是启发式线索。
- 仓库发现支持单仓库根目录，或父目录下一层的 Git 仓库。多仓库模式不收录父目录的散落文件。
- 历史受 `historyBatch`、`maxHistory`、`maxDiffChars` 限制。浅克隆或未完成回填不会被标记
  为完整，反复执行索引可以推进回填。
- AI 上下文有预算，解释文档不能证明已经理解每个文件或业务规则；提交信息不能证明未记录
  的作者动机。
- 工作区复制已索引 UTF-8 文本，不包含依赖、二进制资源、排除文件或源仓库 `.git`。
- 验证只能确认配置命令所检查的内容；代码和解释仍需要审查。更新 AI 文档需重新执行 `explain`。

预算参数见配置模板。通过 `omissions.json` 和 `index.json` 中的
`history.<仓库>.complete` 可以判断覆盖范围。

## 隐私与本地数据

本机模型配置、凭证、生成知识库、审查产物、内部文档和本机专用脚本不纳入版本控制。
仓库提供通用示例，不附带维护者的实际工作配置。

选中的源码与历史会发送给模型适配器。云端适配器会将这些材料发送给其服务提供方；
需要本地处理时，请选择相应的本地适配器。文件名排除不能保证源码没有密钥，
索引前请检查目标项目并配置 `exclude`。

## 开发与测试

```sh
npm run typecheck
npm run test:all
npm run test:project
```

测试使用临时 Git 仓库和注入的模型响应，验证索引、历史、编辑和隔离行为，
不代表真实模型的准确率。

旧多仓库拉取及冲突流程仍可通过 `dist/main.js` 和
[config.example.json](config.example.json) 使用。它与项目知识流程分离，
仍保留 Java 相关假设；启用源工作区写入之前，应独立评估适用性。
