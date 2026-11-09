# Getting started

[中文首页](../../README.zh-CN.md) · [Architecture](architecture.md) · [Validation](validation.md)

## 1. Prepare the tool

Install Node.js 22.13+ and Git. Run from the CodeChronicle checkout:

```bash
npm ci
npm run build
node dist/project/cli.js --help
```

The npm package is named `gitpull` for compatibility and remains `private` to prevent
accidental npm publication. This does not prevent use of the source under the MIT license.

## 2. Index a project without a model

```bash
node dist/project/cli.js index --root ../my-project --output ../my-project-knowledge
node dist/project/cli.js language-inspect --root ../my-project --output ../my-project-knowledge
node dist/project/cli.js graph --root ../my-project --output ../my-project-knowledge
```

Replace both paths. The source and output directories must not contain one another.
A single repository, a parent directory of repositories, and a directory without Git
history are supported. Missing files, unsupported semantics and incomplete history
remain explicit observations. Indexing does not fetch remote commits or run business code.

Useful output includes `index.json`, `knowledge.md`, `omissions.json` and `graph/`.
Generated knowledge contains source text: keep it private, even when the tool itself is public.

## 3. Open the local workbench

Copy [project.config.example.json](../../project.config.example.json) to `project.config.json`.
Edit the top-level `root` and `output`, then select `--profile web` for both index and serve.
The default `local` profile is offline. See [configuration and profiles](configuration.md).
If you prefer a smaller file, the following standalone configuration also works without a profile:

```json
{
  "root": "../my-project",
  "output": "../my-project-knowledge",
  "server": {
    "host": "127.0.0.1",
    "port": 8787,
    "tokenEnv": "PROJECT_SERVICE_TOKEN",
    "allowedActions": ["knowledge-list"]
  },
  "web": {
    "enabled": true,
    "allowTasks": false,
    "allowReview": false,
    "allowApply": false
  }
}
```

Paths inside a config file are relative to that file. Index using the same config
before starting the service. Do not combine `--config` with `--root`/`--output` overrides.

```bash
node dist/project/cli.js index --config project.config.json --profile web
```

Generate a token for your local shell. Print it only in your own terminal for login;
do not put its value into a config file, screenshot or issue.

PowerShell:

```powershell
$env:PROJECT_SERVICE_TOKEN = node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))"
$env:PROJECT_SERVICE_TOKEN
node dist/project/cli.js serve --config project.config.json --profile web
```

Bash:

```bash
export PROJECT_SERVICE_TOKEN="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
printf '%s\n' "$PROJECT_SERVICE_TOKEN"
node dist/project/cli.js serve --config project.config.json --profile web
```

For the standalone JSON shown above, omit `--profile web` because it has no profiles.
Open `http://127.0.0.1:8787/ui/` and enter that token. Stop the service with Ctrl+C.
The workbench provides sources, graphs, contracts, knowledge/experience, tasks and
maintenance records. Write workflows require their own explicit permissions.
The token represents a local operator, not team identity or project-level ACLs.

## 4. Configure optional language analysis

JS/TS static analysis uses the installed TypeScript compiler API. For deeper analysis:

| Provider | Tool preparation | Configuration |
| --- | --- | --- |
| Java | JDK 17+ and `npm run build:parser-java` | `semanticAnalysis.providers: ["java"]` |
| Python | Python 3.11/3.12 on PATH; bundled AST source | `semanticAnalysis.providers: ["python"]` |
| Go | Supported Go 1.22/1.23 toolchain; `npm run build:parser-go -- --go <native executable>` | Explicit `goos`, `goarch` and language version |

Use the `semantic` (Java/Python) or `go` profile in the
[single template](../../project.config.example.json). Prepare tools before enabling that profile.

```bash
node dist/project/cli.js semantic-toolcheck --config project.config.json --profile semantic
node dist/project/cli.js index --config project.config.json --profile semantic
node dist/project/cli.js graph --config project.config.json --profile semantic
```

Helpers parse indexed text; they do not load repository plugins or execute business
methods. This is not an OS sandbox. External dependencies, reflection, dynamic calls,
platform selection and unsupported syntax can produce partial results. Language
recognition does not grant automatic merge eligibility.

## 5. Add a model when needed

Configure `profiles.api.ai` in [the single template](../../project.config.example.json),
then use `--profile api`. Set your endpoint/model and store credentials in the named
environment variable. The `ai` section has this shape:

```json
{
  "ai": {
    "type": "chat-completions",
    "baseUrl": "https://api.example.invalid/v1",
    "model": "YOUR_MODEL",
    "apiKeyEnv": "CODECHRONICLE_API_KEY",
    "timeoutMs": 180000
  }
}
```

This is a fragment to merge into your chosen profile (or a standalone config containing
`root` and `output`); replace the deliberately invalid endpoint. The client appends
`/chat/completions`. The `local-model` profile shows Ollama and task routing;
the `server` profile shows a deployment template. Profiles do not automatically combine.

PowerShell can read a key without putting its value in command history:

```powershell
$env:CODECHRONICLE_API_KEY = [System.Net.NetworkCredential]::new('', (Read-Host 'API key' -AsSecureString)).Password
node dist/project/cli.js ask --config project.config.json --profile api --question "Where is request authentication checked?"
```

The application does not automatically load `.env`. Selected code/context can be sent
to the configured model. Set permitted source scope and provider settings deliberately.
Embedding uses separate configuration; see `profiles.semantic-memory.rag.embedding`
in [the template](../../project.config.example.json).
AI commands do not become offline merely because the workbench is local.

## 6. Explore memory and contracts

Use `--help` for exact arguments before running a write operation:

```bash
node dist/project/cli.js knowledge-list --config project.config.json
node dist/project/cli.js experience-list --config project.config.json
node dist/project/cli.js events-list --config project.config.json
node dist/project/cli.js contract-inspect --config project.config.json
node dist/project/memory-benchmark-cli.js --help
```

Knowledge extraction uses a model and creates candidates. Review exact revisions
before expecting them in context. Contract building requires explicit service/spec
mapping in the template's `contracts`, `contract-java` or `messages` profiles.
These examples preserve disabled contract switches; configure the mapping and enable
it explicitly before using the same profile for index/build/inspect.
Source declaration links do not prove deployed service or message compatibility.

## 7. Back up before maintenance

Stop the local service and choose entirely new, separate backup/restore destinations.
Use the exact full hashes returned by each preceding command:

```text
project-knowledge backup-plan --config project.config.json --kind full-output --output ../backup-plan
project-knowledge backup-run --plan ../backup-plan --expected-hash <planHash> --output ../backup
project-knowledge backup-inspect --backup ../backup
project-knowledge restore-plan --backup ../backup --output ../restore-plan
project-knowledge restore-run --plan ../restore-plan --expected-hash <planHash> --output ../restored-knowledge
```

Without an installed bin, replace `project-knowledge` with `node dist/project/cli.js`.
Angle-bracket values above are descriptions, not literal command arguments.
Backups cover the native output state, including consistent SQLite snapshots; source
repositories need a separate backup. Restoration does not replay failed tasks.

SQLite checkpoint, compaction and namespace retirement have independent switches,
current-backup requirements and exact approval hashes. See the `storage-maintenance`,
`compaction` and `namespace` profiles in [the single template](../../project.config.example.json).
Choose the same effective profile for backup, planning, review and execution.
Quarantine is recoverable storage, not proof of physical space reclaimed. Permanent
purge and online maintenance coordination are outside the current implementation.

## Troubleshooting

- **Source stale / HTTP 409:** stop conflicting work, explicitly update the index, then reload the first page.
- **Graph not built:** check config and helper preparation; a GET request will not build it.
- **Missing model credentials:** export the configured environment variable in the same process/session.
- **Unsupported storage version:** use documented migration/restore workflows; do not edit version markers by hand.
- **Missing test browser:** set `WEB_TEST_BROWSER` to an existing native Chromium/Chrome binary, or explicitly install Playwright Chromium.

For contributing and reproducible tests, see [CONTRIBUTING.md](../../CONTRIBUTING.md).
