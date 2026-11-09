# Third-party notices

CodeChronicle's original source is licensed under [MIT](LICENSE). Dependencies retain
their respective licenses. The repository includes dependency metadata and selected
license texts; it does not include node_modules or browser binaries. Consult each
dependency's package license when redistributing installed dependencies or build artifacts.

## Contract specification parser

The CONTRACT-1 implementation uses these installed dependencies only for parsing declared specifications.
The application does not invoke protoc, load remote imports, or generate runtime code from repository input.

| Package | Pinned installation | License | License text |
| --- | --- | --- | --- |
| protobufjs | 8.8.1, exact direct dependency | BSD-3-Clause | [protobufjs license](licenses/protobufjs-8.8.1.txt) |
| long | 5.3.2, locked transitive dependency | Apache-2.0 | [long license](licenses/long-5.3.2.txt) |

Versions and integrity values are recorded in package-lock.json. License texts were copied unchanged
from the installed packages on 2026-11-06. This notice covers this parser addition; it is not a claim
that the application's complete public distribution licensing review has finished.

The internal source delivery command includes these notices and the lockfile. It does not bundle
node_modules; npm ci remains required to install dependencies. That command prepares local
artifacts and does not upload or publish anything.

## WEB-2 local workbench

React and React DOM are pinned direct dependencies. Vite and React types are pinned build dependencies.
All bundled browser code is local; no CDN scripts, fonts, or telemetry are loaded.

| Package | Locked version | License | Text |
| --- | --- | --- | --- |
| react | 19.3.1 | MIT | [license](licenses/react-19.3.1.txt) |
| react-dom | 19.3.1 | MIT | [license](licenses/react-dom-19.3.1.txt) |
| scheduler | 0.28.0 | MIT | [license](licenses/scheduler-0.28.0.txt) |
| vite | 8.3.6 | MIT | [license](licenses/vite-8.3.6.txt) |
| rolldown | 1.2.16 | MIT | [license](licenses/rolldown-1.2.16.txt) |
| @types/react | 19.3.0 | MIT | [license](licenses/types-react-19.3.0.txt) |
| @types/react-dom | 19.3.0 | MIT | [license](licenses/types-react-dom-19.3.0.txt) |
| csstype | 3.2.3 | MIT | [license](licenses/csstype-3.2.3.txt) |

Rolldown bundled build-tool notices are retained in [third-party licenses](licenses/rolldown-third-party.txt).
Runtime React/Scheduler licenses ship with the internal package. Other build transitive package
versions and integrity remain in the lockfile; complete public redistribution review is still pending.

Playwright 1.65.0 and playwright-core 1.65.0 are locked local test dependencies (Apache-2.0).
Their licenses are retained in [Playwright](licenses/playwright-1.65.0.txt) and
[playwright-core](licenses/playwright-core-1.65.0.txt). Browser binaries are not bundled or silently installed.
The test runner accepts WEB_TEST_BROWSER for an existing local browser; otherwise install a test browser explicitly.
