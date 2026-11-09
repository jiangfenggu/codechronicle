# Contributing

Start with a reproducible problem or a small improvement. Parser gaps, sanitized
fixtures, clearer documentation and platform validation are especially useful.

## Development environment

- Node.js 22.13+ and Git; use `npm ci` with the committed lockfile.
- JDK 17+ with `java`/`javac` on PATH for Java helper tests.
- Python 3.11/3.12 (the recorded full run used 3.12).
- Go 1.22/1.23 for the Go helper; the recorded run used Go 1.23.12 on Windows amd64.
- A local Chromium/Chrome executable or explicitly installed Playwright Chromium for browser flows.

```bash
npm ci
npm run typecheck
npm run build
npm run build:parser-java
```

For Go, supply the native executable explicitly. Full tests also require its path:

```powershell
$env:GITPULL_TEST_GO = (Get-Command go).Source
npm run build:parser-go -- --go $env:GITPULL_TEST_GO
npm run test:all
```

```bash
export GITPULL_TEST_GO="$(command -v go)"
npm run build:parser-go -- --go "$GITPULL_TEST_GO"
npm run test:all
```

The Bash form is provided for setup; full cross-platform acceptance is still pending.
Some fixtures explicitly target the Windows Go configuration. A missing tool is not
a passing semantic test. Keep platform skips and failures visible in your report.

## Focused tests

Build once, then run checks that exercise the affected behavior:

```bash
node --test --test-concurrency=2 dist/project/graph.test.js dist/project/query-graph-selection.test.js
node --test --test-concurrency=2 dist/project/project-backup.test.js dist/project/storage-inspect.test.js
```

For browser tests, `WEB_TEST_BROWSER` can point to an existing native Chrome/Chromium
binary. Otherwise install a browser explicitly with `npx playwright install chromium`.

```bash
npm run test:web
npm run test:web-graph-exploration
npm run test:web-storage
```

Browser fixtures start local services and use temporary synthetic repositories.
Some scripts save diagnostics under `.local/`; inspect them locally and do not commit
tokens, source snapshots, raw real-project reports or private screenshots.

## Changes worth reviewing

1. Explain the concrete problem, affected behavior and source evidence.
2. Reuse native eligibility, source verification and operation validators. Do not add
   a second “trusted” path for a UI, benchmark or model.
3. Keep language/contract uncertainty explicit. Unknown targets must not become exact edges.
4. Test meaningful boundaries: stale inputs, bad references, cancellation, budget limits
   and recovery. Do not create success receipts by hand to bypass the operation under test.
5. Document new config/commands in `docs/public/`, and update examples without credentials.
6. State tests actually run, their environment, and any skipped/untested scope.

Core Chinese comments are welcome; explain intent and failure behavior. Public API and
user guides should remain understandable without internal development notes.

## What belongs in Git

Application source, tests, fixed parser sources, policies, prompts, example configs,
lockfile, public docs and license notices belong here. Build output, dependencies,
local config, tokens, real repository data, generated knowledge and acceptance logs do not.
Use environment-variable names in examples, never their values. Review `git diff --cached`
before committing; `.gitignore` does not remove files already tracked.

Contributions are provided under the project's [MIT license](LICENSE), while third-party
code keeps its own notices. For security issues, follow [SECURITY.md](SECURITY.md).
