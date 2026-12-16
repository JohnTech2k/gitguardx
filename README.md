# GuitGuardX

**Detect early. Collaborate intelligently. Push confidently.**

GuitGuardX is an Antigravity IDE (VS Code-compatible) extension designed to help individual developers and engineering teams monitor Git repository state, track GitHub activity, coordinate branches, and prevent merge conflicts before they happen.

> **Current Stage:** Phase 4 (Stages 1–5 — Backend, Extension Team Client, Activity Publishing & Privacy Controls, and Team Collaboration Dashboard UI) complete and tested offline; backend (`14/14` server tests) and extension (`57/57` extension tests) pass. Live Antigravity IDE & live PostgreSQL verification remain pending.

---

## Implemented Capabilities

### Phase 1 — Extension Foundation
- Automatic Git repository detection (`git rev-parse --show-toplevel`) with detached HEAD and unborn branch handling.
- Activity Bar sidebar container (`gitguard.dashboard`) and status bar integration.

### Phase 2 — Git Monitoring Engine
- Detailed working-tree monitoring (`git status --porcelain=v2 --branch -z`) across modified, added, deleted, renamed, untracked, staged, unstaged, and conflicted files.
- Outgoing (`@{upstream}..HEAD`) and incoming (`HEAD..@{upstream}`) commit detection with safe `git fetch <remote> --prune --no-tags --quiet`.
- Configurable push, divergence, and long-pending-change reminders with deduplication and cooldown throttling.
- Debounced, coalesced automatic refresh (`RefreshController`).

### Phase 3 — GitHub Intelligence & Integration
- **Secure GitHub Authentication (`GitHubAuthService`):**
  - Stores credentials strictly in `vscode.SecretStorage` (`context.secrets`) — never in `settings.json`, `.env`, logs, or Webview HTML.
  - Supports **GitHub OAuth Device Flow** (requires only a user-supplied public `gitguard.github.oauthClientId`; zero client secret embedded) and a **Personal Access Token** fallback.
  - Commands: `GuitGuardX: Connect GitHub`, `GuitGuardX: Disconnect GitHub`, `GuitGuardX: Check GitHub Connection`, `GuitGuardX: Refresh GitHub Data`.
- **GitHub Repository Intelligence (`GitHubRepositoryService`):**
  - Parses HTTPS and SSH `github.com` remotes via `git remote -v`, strips embedded credentials, ignores non-GitHub remotes, and handles multi-remote setups.
  - Displays owner, repository name, sanitized URL, visibility, default branch, last updated timestamp, remote branches, and active branch matching.
- **Pull Request Monitoring (`PullRequestService`):**
  - Lists open pull requests and current-branch PRs (`open`, `closed`, `merged`, `draft`), plus review status, CI/check-run status, updated timestamp, and direct external links (`https://` GitHub URLs only).
  - Never claims a PR is safe to merge solely because checks are passing.
- **GitHub API Commit History (`GitHubCommitService`):**
  - Displays paginated remote commits (`shortSha`, subject, author, date, branch, external link) clearly separated from local Git commit activity.
- **Dashboard Integration:**
  - Preserves all 6 local Git sections and adds 5 **GitHub Intelligence** sections: **GitHub Connection**, **Repository Information**, **Remote Branches**, **Pull Requests**, and **GitHub API Commit History**.

### Phase 4 — Team Collaboration Backend (`server/`)
- **Stage 1 — Backend Foundation:**
  - Standalone TypeScript backend using Node's built-in `node:http` and `pg` (`PostgreSQL`), plus `InMemoryTeamRepository` for automated tests without a running PostgreSQL server.
  - Short-lived HMAC-SHA256 signed & revokable team session tokens (`team_sessions`), multi-instance developer tracking (`clientInstanceId`), hashed single/bounded-use invites (`SHA-256`), RBAC (`admin` / `member`), workspace isolation, explicit Pause Sharing & Leave Workspace endpoints, and source-code/diff/keystroke field rejection.
- **Stage 2 — Real-Time Collaboration Engine:**
  - **Authenticated WebSocket Gateway (`TeamWebSocketGateway`, `ws`):** Authenticates `Authorization: Bearer <token>` on HTTP `upgrade` (rejecting query-string tokens), enforces workspace membership and unpaused sharing status, enforces max payload size (`WS_MAX_PAYLOAD_BYTES`) and per-socket rate limits (`WS_MAX_MESSAGES_PER_WINDOW`), and broadcasts `workspace_snapshot`, `member_presence_changed`, and `overlap_alerts_updated` with duplicate-event suppression.
  - **Presence & Heartbeats:** Tracks `online`, `idle`, and `offline` states, branch name/state, base branch, short HEAD SHA, ahead/behind counts, and heartbeats per `clientInstanceId`.
  - **File Activity & Overlap Engine (`detectFileOverlaps`):** Accepts repo-relative POSIX paths or HMAC blind-index digests (`working_tree` and `unpushed_commit`), rejects absolute paths and `..` traversal, and emits `HIGH` (same-branch) and `MEDIUM` (cross-branch) coordination warnings when multiple active developers share a file key.
  - **REST Polling Fallback:** `GET /api/v1/workspaces/:id/state`, `PUT /api/v1/workspaces/:id/presence`, `PUT /api/v1/workspaces/:id/activity`, and `DELETE /api/v1/workspaces/:id/activity` share the exact same `CollaborationService` auth, validation, and broadcast pipeline.
  - **TTL & Retention Cleanup (`CleanupScheduler`):** Periodically transitions stale presence `online` → `idle` → `offline` and purges expired activity while preserving active sessions and other IDE instances for the same developer.
- **Stage 3 — Extension Team Client (`src/team/`):**
  - **Team Auth (`TeamAuthService`):** Exchanges GitHub identity for short-lived team session tokens stored in `vscode.SecretStorage` (`gitguard.team.session`), completely isolated from GitHub tokens, with restart restoration, expiry detection, and server-side logout revocation.
  - **Team REST Client (`TeamApiClient`):** Enforces HTTPS (allowing localhost HTTP only when `gitguard.team.allowLocalHttp` is true), token redaction, strict response validation, and typed `401`/`403`/`404`/`409`/`429` handling.
  - **Team Realtime Client (`TeamRealtimeClient`):** Connects to `/ws/workspaces/:workspaceId` via `ws` using `Authorization: Bearer` headers (never URL query params), enforces reconnect backoff with jitter, prevents duplicate connections, and automatically falls back to REST polling (`/state`).
  - **Workspace Manager & Commands (`TeamWorkspaceManager`):** Registers `Connect`, `Create`, `Join`, `List`, `Switch`, `Create Invite`, `Disconnect`, `Pause Sharing`, `Resume Sharing`, and `Leave Workspace` commands with confirmation dialogs.
- **Stage 4 — Activity Publishing & Privacy Controls (`src/team/`):**
  - **Per-Workspace Consent (`TeamConsentService`):** Sharing defaults to **OFF** for every workspace. Enabling requires explicit user confirmation after reviewing exact shared/never-shared metadata, persisted per workspace in `context.globalState` (separate from `SecretStorage` auth, `settings.json`, and server membership) so configuration changes or workspace switches never transfer consent.
  - **Safe Metadata Collector & Publisher (`TeamActivityPublisher`):** Debounces repository updates, rate-limits bursts, deduplicates unchanged snapshots, retries transient network failures without disrupting Personal Mode, clears stale files when the working tree becomes clean, and safely inspects outgoing committed file changes (`git diff --name-status -z --no-ext-diff @{upstream}...HEAD`) only when an upstream tracking branch exists.
  - **Path Privacy Modes (`teamPathPrivacy.ts`):** Normalizes paths to repository-relative POSIX paths (rejecting absolute paths, drive/UNC paths, `..` traversal, `.git/`, control characters, and paths over `512` chars) and supports **Mode A** (explicitly approved relative paths) and **Mode B** (deterministic `HMAC-SHA256` blind-index identifiers using `ITeamBlindIndexKeyStore` without ever falling back to plaintext paths).
  - **Explicit Lifecycle Cleanup:** Disabling, pausing, leaving a workspace, disconnecting, switching workspaces, or deactivating the extension immediately cancels timers/in-flight publishes and clears client activity via `DELETE /api/v1/workspaces/:id/activity`.
  - **Stage 4 Commands:** `GuitGuardX: Enable Team Activity Sharing` (`gitguard.team.enableSharing`) and `GuitGuardX: Disable Team Activity Sharing` (`gitguard.team.disableSharing`), alongside `Pause Team Sharing` and `Resume Team Sharing` and status bar sharing indicators.
- **Stage 5 — Team Collaboration Dashboard UI (`src/team/teamDashboardModel.ts`, `src/ui/teamDashboardRenderer.ts`, `src/ui/webviewMessages.ts`):**
  - **Unified Sidebar Dashboard (`A–F` Sections):** Combines Personal Git & GitHub sections cleanly with **Team Connection**, **Team Members** (grouped per developer with multi-IDE instance indicators), **Active Branches** (branch, base branch, short HEAD SHA, ahead/behind counts), **File Activity** (relative paths or clearly labeled one-way **HMAC ID** identifiers), **Overlap Alerts** (coordination risk warnings explicitly labeled as non-proof of merge conflicts), and **Sharing & Privacy** controls (Enable, Pause, Resume, Disable, Switch Workspace, Leave Workspace).
  - **Differential Real-Time Updates:** `GitGuardSidebarProvider` subscribes to `TeamWorkspaceManager.onDidChangeState` and patches only changed Team section containers (`#gg-team-connection` … `#gg-team-privacy`) via `postMessage`, preserving Personal Git DOM and scroll state without full HTML reloads.
  - **Webview Security:** Enforces per-render CSP nonces, `escapeHtml` across all dynamic fields, strict allowlist validation (`validateIncomingWebviewMessage`), token redaction, and HMAC plaintext-path blocking.

---

## Team Sharing Privacy Model (Stage 4)

| Category | Exact Fields |
| :--- | :--- |
| **Shared (only after explicit per-workspace opt-in)** | Workspace ID, developer profile ID, `clientInstanceId`, branch name & state (`branch`/`detached`/`unborn`), target/base branch, short HEAD SHA, ahead/behind counts, `online`/`idle` status, timestamp, and either **Mode A** repo-relative POSIX paths or **Mode B** `hmac:<sha256>` blind-index IDs with `changeKind` (`modified`/`added`/`deleted`/`renamed`/`untracked`/`conflicted`) and `scope` (`working_tree`/`unpushed_commit`). |
| **Never Shared** | Source code, file contents, diff hunks, patches, editor text, keystrokes, GitHub tokens, team session tokens, invite codes, workspace HMAC keys, `.git/` metadata, or paths outside the repository. |

- **HMAC Blind-Index Limitation:** Automatic end-to-end key distribution between developer devices is not yet implemented. If a workspace enforces HMAC blind indexing (or the user selects HMAC mode) without a key provisioned out-of-band in `vscode.SecretStorage`, HMAC activity publishing stays **disabled (`hmac-unavailable`)** and never silently downgrades to plaintext paths.

---

## GitHub Authentication Setup & Permissions

1. Run **GuitGuardX: Connect GitHub** from the Command Palette or click **Connect GitHub** in the sidebar.
2. Choose either:
   - **OAuth Device Flow (Browser):** Set `gitguard.github.oauthClientId` in Settings to your GitHub OAuth App's public **Client ID** (enable *Device Authorization Flow* in your GitHub OAuth App settings; no client secret is needed or accepted). GuitGuardX copies the verification code to your clipboard and opens `https://github.com/login/device`.
   - **Personal Access Token:** Paste a least-privilege token into the masked password prompt.
3. **Recommended Least-Privilege Permissions:**
   - **Fine-grained PAT (recommended):** Grant read-only repository permissions for **Metadata**, **Contents**, **Pull requests**, and **Commit statuses / Checks** on only the target repositories.
   - **Classic PAT / OAuth scopes:** `public_repo` (public repos only) or `repo` (if monitoring private repositories) plus `read:user`.
4. To disconnect or verify credentials at any time, run **GuitGuardX: Disconnect GitHub** or **GuitGuardX: Check GitHub Connection** (or use the sidebar **Check** / **Disconnect** buttons).

---

## Configuration Settings (Extension)

Configure under **Settings → Extensions → GuitGuardX** (`gitguard.*`):

| Setting | Default | Description |
| :--- | :--- | :--- |
| `gitguard.reminders.enabled` | `true` | Enable or disable reminder popup notifications. |
| `gitguard.reminders.frequencyMinutes` | `30` | Minimum interval in minutes between reminder popups. |
| `gitguard.reminders.pendingChangesThresholdMinutes` | `30` | Minutes uncommitted changes can remain pending before reminding. |
| `gitguard.reminders.unpushedCommitThreshold` | `1` | Minimum unpushed commits before reminding. |
| `gitguard.fetch.autoFetchOnRefresh` | `true` | Automatically run safe remote `git fetch` when due. |
| `gitguard.fetch.intervalMinutes` | `5` | Minimum minutes between automatic remote fetches. |
| `gitguard.github.oauthClientId` | `""` | Public GitHub OAuth App Client ID for Device Flow (no secret). |
| `gitguard.github.autoRefreshIntervalMinutes` | `5` | Minimum minutes between automatic GitHub API refreshes. |
| `gitguard.github.commitHistoryLimit` | `10` | Commits per page (1–50) for GitHub Commit History. |
| `gitguard.team.enabled` | `false` | Enable Team Collaboration Mode (disabled by default; requires explicit opt-in). |
| `gitguard.team.serverUrl` | `""` | GuitGuardX Team backend base URL (HTTPS required in production). |
| `gitguard.team.allowLocalHttp` | `false` | Allow plain HTTP/WS strictly for `localhost` / `127.0.0.1` local development. |
| `gitguard.team.pollingIntervalSeconds` | `30` | REST polling interval in seconds when falling back from WebSockets. |

---

## Security Architecture & API Limits

- **Credential Isolation:** Extension tokens live only in `vscode.SecretStorage`; backend sessions use HMAC-SHA256 signed tokens stored hashed in `team_sessions`; tokens are never accepted in URL query strings.
- **Redaction:** `redactSensitiveTokens`, `redactSecrets`, and `sanitizeGitMessage` scrub GitHub tokens, session/invite secrets, `Bearer` headers, and DB/URL credentials from error outputs.
- **Zero Source Code Transmitted:** `assertNoSourceCodeFields` and `validateRepoRelativePathKey` reject source code, diffs, keystrokes, absolute paths, and `..` traversal; optional HMAC blind indexing hides filenames even from the server.
- **Strict Transport & CSP:** GitHub REST/OAuth calls enforce `https://`. Production server mode forbids `ALLOW_INSECURE_HTTP=true` and requires TLS (`https://` / `wss://`). Extension Webviews enforce per-render CSP nonces (`default-src 'none'`), HTML escaping, and strict `https://github.com` validation before `vscode.env.openExternal`.
- **Non-Destructive:** GuitGuardX never runs automatic `push`, `pull`, `merge`, `rebase`, or `reset`.

---

## Project Structure

```text
Gitguard/
├── .vscode/
│   ├── launch.json                      # Extension Development Host launch config (F5)
│   └── tasks.json                       # Default TypeScript build task
├── media/
│   └── gitguard-icon.svg                # Activity Bar vector icon
├── src/                                 # VS Code / Antigravity Extension (Phases 1–3)
│   ├── extension.ts
│   ├── extensionWiring.ts
│   ├── git/
│   ├── github/
│   ├── monitoring/
│   ├── team/                            # Phase 4 Stages 3–4 Team client (auth, REST, WS/polling, consent, path privacy, publisher)
│   ├── types/
│   ├── ui/
│   └── utils/
├── test/                                # Extension automated tests (57 tests)
├── server/                              # Phase 4 Team Collaboration Backend (Stages 1–2)
│   ├── migrations/
│   │   └── 001_initial_schema.sql
│   ├── src/
│   │   ├── auth/
│   │   ├── config/
│   │   ├── db/
│   │   ├── http/
│   │   ├── repositories/
│   │   ├── security/
│   │   ├── services/
│   │   └── ws/
│   ├── test/                            # Server automated tests (14 tests + optional live PG)
│   ├── .env.example
│   ├── package.json
│   └── tsconfig.json
├── package.json
├── tsconfig.json
├── .vscodeignore
└── README.md
```

---

## Automated Testing

Extension tests (Phases 1–3):

```bash
npm install
npm run typecheck
npm test
```

Team backend tests (Phase 4 Stages 1–2):

```bash
npm --prefix server install
npm --prefix server run typecheck
npm --prefix server test
```

All GitHub API extension tests use mocked `IHttpTransport` and in-memory `ISecretStore`. All Stage 1–2 server tests run without Docker or a live database using `InMemoryTeamRepository`, mocked `pg.Pool`, and local `ws` clients (plus an optional live PostgreSQL test suite skipped unless `GITGUARD_TEST_DATABASE_URL` is set).

## PostgreSQL Setup (Local or Managed)

1. Create a PostgreSQL 14+ database (for example, `gitguardx_team`) and user on a local PostgreSQL installation or managed Postgres provider (Docker is not required).
2. Configure environment variables from `server/.env.example`:
   ```bash
   cp server/.env.example server/.env
   # Set DATABASE_URL, DATABASE_SSL, SESSION_SIGNING_SECRET, and optional heartbeat/TTL values
   ```
3. Compile and apply SQL migrations:
   ```bash
   npm --prefix server run compile
   npm --prefix server run migrate
   ```
4. Start the team server:
   ```bash
   npm --prefix server start
   ```
5. *(Optional)* Run the live PostgreSQL integration test suite:
   ```bash
   GITGUARD_TEST_DATABASE_URL="postgres://user:pass@localhost:5432/gitguardx_team" npm --prefix server test
   ```

## Manual Testing Inside Antigravity IDE

1. Open `/home/johnson/Documents/Projects/Gitguard` in Antigravity IDE and press `F5` to launch the **Extension Development Host**.
2. Open a repository with a `github.com` remote (HTTPS or SSH) and open the **GuitGuardX** sidebar.
3. Click **Connect GitHub**, connect via OAuth Device Flow or a Personal Access Token, and verify repository metadata, remote branches, pull requests, and commit history.

---

## Known Limitations

- **Live PostgreSQL Verification Pending:** `PostgresTeamRepository` is tested via a mocked `pg.Pool`; live PostgreSQL integration requires setting `GITGUARD_TEST_DATABASE_URL`.
- **Antigravity IDE Live Phase 3–4 Verification Pending:** Extension Development Host (`F5`) testing inside Antigravity IDE with live GitHub repositories, live Team WebSocket backend, and `vscode.SecretStorage` has not been executed from this CLI.
- **HMAC E2E Key Distribution Pending:** Clients require out-of-band HMAC key provisioning in `SecretStorage` before HMAC blind-index file publishing can activate; automatic key exchange is deferred.
- **Coordination Warnings Only:** Phase 4 overlap detection flags shared file activity keys (`HIGH`/`MEDIUM`/`LOW`) as coordination warnings; isolated merge simulation belongs to Phase 5.

---

## Remaining Roadmap

- **Phase 5 — Conflict Intelligence:** Branch comparison, overlapping file analysis, isolated temporary worktree merge testing, risk classification (`LOW`, `MEDIUM`, `HIGH`, `BLOCKED`), and safe next-action guidance.
- **Phase 6 — Testing & Release:** Extension host integration tests, security review, performance optimization, and `.vsix` packaging.
