---
name: orbit-local-delivery
description: Run Orbit delivery work on the client machine against the configured local checkout, including project-native build and device upload. Use when the platform runs on a remote server and cannot access a developer's /Users or local workspace path, or when the user asks to execute the client path locally through a script or Codex skill.
---

# Orbit Local Delivery

The platform server stores work items and repository metadata, but code changes,
tests, commits and pushes must execute on the client that owns the checkout.

## One-click from the Orbit page

Start and keep the local agent running:

```bash
npm run feishu:agent
```

In the delivery dialog choose `客户端本地` and click `一键本机执行`. When the selected
client is the current terminal, the page posts directly to the loopback agent so
design screenshots never leave the browser or reach the platform database. For a
different online client, the page posts a `delivery_start` command to the
same-origin platform API and that agent claims it on its next heartbeat. The
agent fetches `/api/bootstrap`, resolves `localPath` and `branch` from the
repository configuration, and executes the same runner below.

The delivery command only contains the work-item ID, repository ID and
commit/push/close booleans. Requirement breakdown and design reference are saved
through `PUT /api/work-items/:id/delivery-context`; screenshots are never saved
there. Screenshots stay in browser IndexedDB and are posted directly to the
current terminal's loopback agent, which stages them in a temporary directory
for the runner and removes it after the job. For current-terminal execution a
requirement can be satisfied by 1-10 screenshots (max 500KB each, 5MB total) or
a 20+ character breakdown or a design reference. Remote and server execution
require the breakdown or design reference because screenshots are local-only.
Defects are exempt. Selected images and Feishu defect attachments are passed to `codex exec --image`; animated GIF, APNG, animated WebP and MP4 video inputs are sampled into ordered static contact sheets first so the model does not only see the first frame. The agent reports seven step states through
`POST /api/integrations/feishu/agent/commands/:id/progress`: connectivity
(platform + contract + checkout), requirement analysis, business LDD, business
coding, evidence, commit/push and platform write-back. At the start of each phase
Codex writes `delivery-artifacts/<work-item>/.phase-current` with
`analysis|ldd|coding` and prints the matching `LOCAL_DELIVERY_PHASE` marker. The
agent polls that marker and infers the phase from real workspace changes, so the
live step state can move even while `codex exec` buffers its output. Inspect the failed step and its log instead of treating
`fetch failed` as a Codex error. Platform health/bootstrap reads retry transient
network failures automatically.

Set `CODEX_BIN` to the absolute Codex executable when launchd/systemd does not
inherit the user's shell `PATH`. The agent health endpoint must show
`codex.available = true` before a delivery can start.

## Runner

Use this manual form only for diagnostics or when the page agent is unavailable.
From the Orbit project root:

```bash
npm run deliver:local -- \
  --api https://8.145.45.84:8787 \
  --work-item REQ-1137 \
  --repo repo-1 \
  --path /Users/chenhuaqu/sme/sme-main \
  --branch dev-harvey \
  --run \
  --push
```

The runner validates the absolute path, Git root, branch and origin, writes
`delivery-artifacts/<work-item>/codex-prompt.md`, then starts `codex exec` in the
client checkout. Add `--push` only when the user has authorized an external branch
write; non-interactive use also requires `--yes`. `--close` records a completed
local defect as closed and reuses the platform's Feishu close outbox.

## Project-native build and upload

When local build or upload is requested, resolve the command from the checkout
before asking the operator for command text. Use the repository's remote device
address and its selected device account; accept either `host:port` or a full HTTPS
URL for the address. The device username and password come from the encrypted
account-center record and are injected into the authorized local agent at claim
time. Port and artifact naming normally come from the project's own scripts.

For the SME checkout, inspect the actual manifests rather than assuming names:

- `web/package.json`: use the project build script (`build`, or the device-specific
  `build:web` variant when it is the applicable command).
- `lua/tools/package.json`: use `tar:ac`, `tar:ap` or `tar:switch` for Lua packaging.
  Use `myac`, `myap` or `mysw` for Lua upload, and `myacweb`, `myapweb` or
  `myswweb` for Web upload.
- Invoke the project's Yarn upload script directly. Append `--ip`, `--port`,
  `--username` and `--password` after the script name so the configured Orbit
  values override any defaults hard-coded in `package.json`. Pass credentials
  through `DEVICE_*` environment variable expansion rather than literal command
  text, and use Yarn's silent mode so the expanded password is not echoed.

Run build first, then upload. Capture the real command, exit code and useful output.
Record a successful build/upload only from successful process exits; never fabricate
`build-report.md`, `build.log`, `upgrade-report.md` or `upgrade.log`. If the project
has no matching script or required credential, stop and report the exact missing
input instead of inventing a shell command or uploading to a hard-coded address.

## Required behavior

- Use `$rjcloud-local-delivery` for RJ Cloud domain and local safety. Follow the
  official SME stage chain from the 天枢 Forge manual
  (https://ruijie.feishu.cn/wiki/Z6yYwTkJfiteT0k5vKHcbtPFnad, baseline 2026-10-29):
  `clarify-requirements → tech-design + case-design → implementation + Web/Lua
specialties → integration-test → e2e-test → aicr-workflow → aicr-commit/aicr-pr`.
  `$sdd` is only an optional local orchestrator when installed; the stage chain above
  is authoritative.
- Select SME Web specialties from `developer`, `frontend-*`, module federation,
  `echarts`, `menu-module-registration`, `platform-ifdef`, `i18n-usage`,
  `theme-management` and `timezone-format`. Use `lua-module-dev` for LuCI four-layer
  work. SME local entries are `i18n-playwright-mcp-screenshot`,
  `performance-optimization`, `rule-management-lua`,
  `sensitive-keyword-management` and `switch-lua-debug-deploy`.
- If a named organization skill is unavailable in this Codex session, follow its
  stage contract manually and do not claim the skill ran. Design references and
  screenshots are inputs, never acceptance evidence.
- Skill execution logging: every time a Skill is actually executed in this run,
  emit `ORBIT_SKILL_EVENT` lines to stdout at start and finish. Do not invent
  events for Skills that did not run.
  ```text
  ORBIT_SKILL_EVENT:{"phase":"start","skillKey":"...","skillName":"...","stage":"..."}
  ORBIT_SKILL_EVENT:{"phase":"finish","skillKey":"...","skillName":"...","stage":"...","status":"success|failed|skipped","detail":"...","evidence":"..."}
  ```
  A `finish` event must include a stable `skillKey` (for example `aicr-commit`)
  and `status` (`success`, `failed`, or `skipped`). `evidence` must identify a
  reviewable file, command, tool result, report path, or commit hash; a model
  statement alone is not evidence. A `success` event without evidence is recorded
  as `unknown`. If a Skill is unavailable in this Codex session, record `skipped`
  or do not report it, and never mark it `success`. Each actual Skill execution
  must emit its own start and finish events.
- When the Codex session exposes the `feishu` MCP server, use it to read linked
  Feishu documents, Wiki pages, screenshots or messages needed by the work item.
  Meegle work items remain platform-provided and authoritative. MCP output is
  supporting input, not evidence that code, tests or delivery succeeded.
- When the `meegle` MCP server is available, use it for live requirement or defect
  detail lookup when the platform context is incomplete. Do not treat MCP reads as
  acceptance evidence, and do not use write operations without explicit approval.
- Read the nearest `AGENTS.md` before editing `web/` or `lua/`.
- Produce real design, integration and test reports. Never fabricate results.
- Commit stage follows the sme-main `/aicr-commit` contract (`$aicr-commit` when
  the Codex session exposes it). Read `.claude/skills-overlay/aicr-commit/SKILL.md`,
  `.claude/skills/aicr-workflow/SKILL.md` and
  `.claude/skills/aicr-pr/references/title-rules.md` before relying on it. The
  staged AICR review must report `approved: true` for the current diff; never
  commit secrets or `.env*`, and never use `--force` or an unauthorized amend.
- Use the shared AICR commit title format: `【缺陷修复】{id} {description}` for
  defects, `【需求实现】{id} {description}` for requirements, and an appropriate
  `【工程】` / `【AI】` / `【国际化】` / `【样式】` / `【重构】` / `【性能】` /
  `【文档】` / `【NA】` prefix when there is no work-item id.
- Mode-switch work uses the LDD at
  `web/docs/ldd/SME-模式切换-LDD.md`. Read it before design or coding and trace
  the frontend (`web/components/views/modeSwitch`), Lua module
  (`lua/luci/modules/mode_switch`), menu registration, confirmation and failure
  states described by the LDD.
- The coding Codex pass must not create, stage, amend, or push Git commits. After it
  exits, the runner starts a second Codex pass in the same checkout that executes
  `/aicr-commit` (staged AICR review + `.git/aicr-ai-review-latest.json` gate +
  AICR-compliant commit title) and never pushes; only an authorized runner `--push` writes the
  remote branch. The runner fails when Codex changes no non-Markdown source file,
  even if design or report documents were generated, and it fails instead of
  creating a commit when AICR review is missing, stale, or not `approved: true`.
  The commit pass must never stage `.env*`, secrets, `delivery-artifacts/**`, logs,
  build output, test files (`__tests__/**`, `*.test.*`, `*.spec.*`), temporary
  harness directories, work-item-specific `vite`/`vitest` configs, verification
  scripts or unrelated files. Tests may be executed as verification evidence but
  must remain uncommitted. Put transient harness assets under
  `delivery-artifacts/<work-item>/` or the system temp directory instead of the
  source tree. For a Feishu defect with auto-close enabled, validate
  `delivery-artifacts/<work-item>/feishu-resolution.md` before commit/push and
  run a dedicated Codex generation pass when it is missing or incomplete. A
  resolution failure must stop delivery before the commit is pushed. After a
  successful or recorded-failed platform write-back, remove the current work
  item's generated reports, screenshots, logs and `delivery-artifacts/<work-item>`
  directory; keep them only when the platform itself could not record the outcome.
  Build,
  device-upgrade and test stages stay `pending` unless `build-report.md`/`build.log`,
  `upgrade-report.md`/`upgrade.log`, and `test-report.md` actually exist.
- The server rejects `POST /api/pipelines` and `/advance`; only
  `POST /api/pipelines/local` may record a client result.
- Every one-click run must leave a pipeline record. Successful runs, failed runs and
  runs that intentionally skip commit (`--no-commit`) all write to
  `POST /api/pipelines/local`; failures keep the actual failed stage and error instead of
  disappearing from the pipeline history.
- The runner commits only after validating real source changes and the design and
  integration reports. Do not push unless the runner was invoked with `--push`
  and the user authorized the external write.
- Delivery has independent budgets: coding Codex defaults to 150 minutes
  (`LOCAL_DELIVERY_CODEX_TIMEOUT_MS`), `/aicr-commit` defaults to 30 minutes
  (`LOCAL_DELIVERY_COMMIT_TIMEOUT_MS`), and the agent outer budget defaults to
  210 minutes (`FEISHU_AGENT_DELIVERY_TIMEOUT_MS`). The runner prints
  `LOCAL_DELIVERY_STAGE:codex|commit|push|writeback` markers and writes
  `codex.log` / `codex-commit.log` under `delivery-artifacts/<work-item>/` so a
  timeout is attributed to the real stage instead of the initial JSON output.
- Keep credentials and Feishu/Git tokens out of prompts, logs and reports.
- The local agent exposes the authoritative live job at `GET /status` (and
  `GET /delivery/status/<job-id>`). A job is still running only while
  `status=running` and `processAlive=true`; `running` with `processAlive=false`
  is a stale state that needs agent restart or cleanup. `POST /delivery/cancel`
  kills the local delivery process group; closing the delivery dialog only stops
  browser polling and must not be described as terminating the task.
