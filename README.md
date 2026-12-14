# GuitGuardX

**Detect early. Collaborate intelligently. Push confidently.**

GuitGuardX is an Antigravity IDE (VS Code-compatible) extension designed to help individual developers and engineering teams monitor Git repository state, track GitHub activity, coordinate branches, and prevent merge conflicts before they happen.

> **Current Stage:** Phase 4 (Stage 1 — Team Backend Foundation) implemented and unit/integration-tested in `server/` with `InMemoryTeamRepository` and mocked `pg.Pool`; Phases 1–3 remain operational (36/36 extension tests passing).

### Phase 4 — Team Collaboration (Stage 1: Backend Foundation)
- Standalone TypeScript backend in `server/` using Node's built-in `node:http` (no external HTTP framework) and `pg` (`PostgreSQL`).
- Repository abstraction (`ITeamRepository`) with `PostgresTeamRepository` (parameterized queries + `FOR UPDATE` transactional invite locking) and `InMemoryTeamRepository` for automated tests without a running PostgreSQL server.
- Short-lived HMAC-SHA256 signed & revokable team session tokens (`team_sessions`), multi-instance developer tracking (`clientInstanceId`), hashed single/bounded-use invites (`SHA-256`), RBAC (`admin` / `member`), workspace isolation, explicit Pause Sharing & Leave Workspace endpoints, and source-code/diff field rejection.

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

### Phase 4 — Team Collaboration (Stage 1: Backend Foundation)
- Standalone TypeScript backend in `server/` using Node's built-in `node:http` (no external HTTP framework) and `pg` (`PostgreSQL`).
- Repository abstraction (`ITeamRepository`) with `PostgresTeamRepository` (parameterized queries + `FOR UPDATE` transactional invite locking) and `InMemoryTeamRepository` for automated tests without a running PostgreSQL server.
- Short-lived HMAC-SHA256 signed & revokable team session tokens (`team_sessions`), multi-instance developer tracking (`clientInstanceId`), hashed single/bounded-use invites (`SHA-256`), RBAC (`admin` / `member`), workspace isolation, explicit Pause Sharing & Leave Workspace endpoints, and source-code/diff field rejection.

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

### Phase 4 — Team Collaboration (Stage 1: Backend Foundation)
- Standalone TypeScript backend in `server/` using Node's built-in `node:http` (no external HTTP framework) and `pg` (`PostgreSQL`).
- Repository abstraction (`ITeamRepository`) with `PostgresTeamRepository` (parameterized queries + `FOR UPDATE` transactional invite locking) and `InMemoryTeamRepository` for automated tests without a running PostgreSQL server.
- Short-lived HMAC-SHA256 signed & revokable team session tokens (`team_sessions`), multi-instance developer tracking (`clientInstanceId`), hashed single/bounded-use invites (`SHA-256`), RBAC (`admin` / `member`), workspace isolation, explicit Pause Sharing & Leave Workspace endpoints, and source-code/diff field rejection.

---

## Configuration Settings

Configure under **Settings → Extensions → GuitGuardX** (`gitguard.*`):

| Setting | Default | Description |
| :### Phase 4 — Team Collaboration (Stage 1: Backend Foundation)
- Standalone TypeScript backend in `server/` using Node's built-in `node:http` (no external HTTP framework) and `pg` (`PostgreSQL`).
- Repository abstraction (`ITeamRepository`) with `PostgresTeamRepository` (parameterized queries + `FOR UPDATE` transactional invite locking) and `InMemoryTeamRepository` for automated tests without a running PostgreSQL server.
- Short-lived HMAC-SHA256 signed & revokable team session tokens (`team_sessions`), multi-instance developer tracking (`clientInstanceId`), hashed single/bounded-use invites (`SHA-256`), RBAC (`admin` / `member`), workspace isolation, explicit Pause Sharing & Leave Workspace endpoints, and source-code/diff field rejection.

--- | :### Phase 4 — Team Collaboration (Stage 1: Backend Foundation)
- Standalone TypeScript backend in `server/` using Node's built-in `node:http` (no external HTTP framework) and `pg` (`PostgreSQL`).
- Repository abstraction (`ITeamRepository`) with `PostgresTeamRepository` (parameterized queries + `FOR UPDATE` transactional invite locking) and `InMemoryTeamRepository` for automated tests without a running PostgreSQL server.
- Short-lived HMAC-SHA256 signed & revokable team session tokens (`team_sessions`), multi-instance developer tracking (`clientInstanceId`), hashed single/bounded-use invites (`SHA-256`), RBAC (`admin` / `member`), workspace isolation, explicit Pause Sharing & Leave Workspace endpoints, and source-code/diff field rejection.

--- | :### Phase 4 — Team Collaboration (Stage 1: Backend Foundation)
- Standalone TypeScript backend in `server/` using Node's built-in `node:http` (no external HTTP framework) and `pg` (`PostgreSQL`).
- Repository abstraction (`ITeamRepository`) with `PostgresTeamRepository` (parameterized queries + `FOR UPDATE` transactional invite locking) and `InMemoryTeamRepository` for automated tests without a running PostgreSQL server.
- Short-lived HMAC-SHA256 signed & revokable team session tokens (`team_sessions`), multi-instance developer tracking (`clientInstanceId`), hashed single/bounded-use invites (`SHA-256`), RBAC (`admin` / `member`), workspace isolation, explicit Pause Sharing & Leave Workspace endpoints, and source-code/diff field rejection.

--- |
| `gitguard.reminders.enabled` | `true` | Enable or disable reminder popup notifications. |
| `gitguard.reminders.frequencyMinutes` | `30` | Minimum interval in minutes between reminder popups. |
| `gitguard.reminders.pendingChangesThresholdMinutes` | `30` | Minutes uncommitted changes can remain pending before reminding. |
| `gitguard.reminders.unpushedCommitThreshold` | `1` | Minimum unpushed commits before reminding. |
| `gitguard.fetch.autoFetchOnRefresh` | `true` | Automatically run safe remote `git fetch` when due. |
| `gitguard.fetch.intervalMinutes` | `5` | Minimum minutes between automatic remote fetches. |
| `gitguard.github.oauthClientId` | `""` | Public GitHub OAuth App Client ID for Device Flow (no secret). |
| `gitguard.github.autoRefreshIntervalMinutes` | `5` | Minimum minutes between automatic GitHub API refreshes. |
| `gitguard.github.commitHistoryLimit` | `10` | Commits per page (1–50) for GitHub Commit History. |

### Phase 4 — Team Collaboration (Stage 1: Backend Foundation)
- Standalone TypeScript backend in `server/` using Node's built-in `node:http` (no external HTTP framework) and `pg` (`PostgreSQL`).
- Repository abstraction (`ITeamRepository`) with `PostgresTeamRepository` (parameterized queries + `FOR UPDATE` transactional invite locking) and `InMemoryTeamRepository` for automated tests without a running PostgreSQL server.
- Short-lived HMAC-SHA256 signed & revokable team session tokens (`team_sessions`), multi-instance developer tracking (`clientInstanceId`), hashed single/bounded-use invites (`SHA-256`), RBAC (`admin` / `member`), workspace isolation, explicit Pause Sharing & Leave Workspace endpoints, and source-code/diff field rejection.

---

## Security Architecture & API Limits

- **Credential Isolation:** Tokens live only in `vscode.SecretStorage`. They are never written to settings, files, logs, or Webview HTML/messages.
- **Redaction:** `redactSensitiveTokens` and `sanitizeGitMessage` scrub `ghp_`/`gho_`/`github_pat_` tokens, `Bearer`/`token` headers, and embedded URL credentials from all error surfaces.
- **Strict Transport & CSP:** All GitHub REST/OAuth calls enforce `https://` via `node:https`. Webviews use per-render cryptographic nonces (`default-src 'none'`), HTML escaping, and strict `https://github.com` validation before `vscode.env.openExternal`.
- **Non-Destructive:** GuitGuardX never runs automatic `push`, `pull`, `merge`, `rebase`, or `reset`.
- **API Rate Limits:** `GitHubCoordinator` caches repository/PR/commit responses for `gitguard.github.autoRefreshIntervalMinutes`, restricts PR review/check enrichment to the top 5 PRs, avoids unauthenticated background polling when disconnected, and surfaces `403`/`429` rate-limit reset times clearly.

### Phase 4 — Team Collaboration (Stage 1: Backend Foundation)
- Standalone TypeScript backend in `server/` using Node's built-in `node:http` (no external HTTP framework) and `pg` (`PostgreSQL`).
- Repository abstraction (`ITeamRepository`) with `PostgresTeamRepository` (parameterized queries + `FOR UPDATE` transactional invite locking) and `InMemoryTeamRepository` for automated tests without a running PostgreSQL server.
- Short-lived HMAC-SHA256 signed & revokable team session tokens (`team_sessions`), multi-instance developer tracking (`clientInstanceId`), hashed single/bounded-use invites (`SHA-256`), RBAC (`admin` / `member`), workspace isolation, explicit Pause Sharing & Leave Workspace endpoints, and source-code/diff field rejection.

---

## Project Structure

```text
Gitguard/
├── .vscode/
│   ├── launch.json                      # Extension Development Host launch config (F5)
│   └── tasks.json                       # Default TypeScript build task
├── media/
│   └── gitguard-icon.svg                # Activity Bar vector icon
├── src/
│   ├── extension.ts                     # Activation, commands, settings, watchers
│   ├── extensionWiring.ts               # Shared service wiring helpers
│   ├── git/
│   │   ├── gitExecutor.ts               # Safe Git CLI execution (execFile) & redaction
│   │   └── gitRepositoryDetector.ts     # Porcelain v2 parser, commit logs, safe fetch
│   ├── github/
│   │   ├── githubApiClient.ts           # HTTPS-only GitHub client, rate limits, redaction
│   │   ├── githubAuthService.ts         # SecretStorage lifecycle, Device Flow & PAT auth
│   │   ├── githubCommitService.ts       # Paginated GitHub Commit History API service
│   │   ├── githubCoordinator.ts         # Caching, throttling, & GitHub state orchestration
│   │   ├── githubRepositoryService.ts   # Remote URL parsing, repo metadata & branches
│   │   └── pullRequestService.ts        # Open & branch PRs, review & CI check status
│   ├── monitoring/
│   │   ├── pushReminderService.ts       # Reminder evaluation, deduplication, throttling
│   │   └── refreshController.ts         # Debounced & coalesced refresh coordinator
│   ├── types/
│   │   ├── git.ts                       # Local Git & dashboard view-model types
│   │   └── github.ts                    # GitHub domain models
│   ├── ui/
│   │   ├── dashboardRenderer.ts         # Pure CSP-hardened HTML dashboard renderer
│   │   ├── sidebarProvider.ts           # WebviewViewProvider message & render bridge
│   │   └── statusBarController.ts       # Status bar branch, change, & sync summary
│   └── utils/
│       └── html.ts                      # HTML escaping & cryptographic nonce generator
├── test/
│   ├── dashboardRenderer.test.ts        # Dashboard disconnected/connected/loading/XSS tests
│   ├── gitRepositoryDetector.test.ts    # Porcelain v2 & local repo tests
│   ├── githubAuth.test.ts               # SecretStorage, Device Flow, & redaction tests
│   ├── githubCommitService.test.ts      # Commit history & pagination tests
│   ├── githubRepository.test.ts         # HTTPS/SSH/non-GitHub/multi-remote tests
│   ├── phase2Monitoring.test.ts         # Remote fetch, reminders, & refresh tests
│   ├── pullRequestService.test.ts       # PR states, reviews, checks, & rate-limit tests
│   └── simpleSmoke.test.ts              # End-to-end sample repository smoke test
├── server/                              # Phase 4 Stage 1 Team Collaboration Backend
│   ├── migrations/
│   │   └── 001_initial_schema.sql       # PostgreSQL schema (developers, sessions, workspaces, invites, presence, file_activities)
│   ├── src/
│   │   ├── auth/                        # GitHub token verifier & HMAC session service
│   │   ├── config/                      # Environment configuration validator
│   │   ├── db/                          # Transactional SQL migration runner
│   │   ├── http/                        # Built-in node:http server & strict payload validation
│   │   ├── repositories/                # ITeamRepository, Postgres & In-Memory adapters
│   │   ├── security/                    # Secret hashing, HMAC signing & token redaction
│   │   └── services/                    # Workspace RBAC & invite lifecycle service
│   ├── test/                            # Stage 1 security, RBAC/HTTP API & mocked pg tests
│   ├── .env.example
│   ├── package.json
│   └── tsconfig.json
├── package.json
├── tsconfig.json
├── .vscodeignore
└── README.md
```

### Phase 4 — Team Collaboration (Stage 1: Backend Foundation)
- Standalone TypeScript backend in `server/` using Node's built-in `node:http` (no external HTTP framework) and `pg` (`PostgreSQL`).
- Repository abstraction (`ITeamRepository`) with `PostgresTeamRepository` (parameterized queries + `FOR UPDATE` transactional invite locking) and `InMemoryTeamRepository` for automated tests without a running PostgreSQL server.
- Short-lived HMAC-SHA256 signed & revokable team session tokens (`team_sessions`), multi-instance developer tracking (`clientInstanceId`), hashed single/bounded-use invites (`SHA-256`), RBAC (`admin` / `member`), workspace isolation, explicit Pause Sharing & Leave Workspace endpoints, and source-code/diff field rejection.

---

## Automated Testing

Extension tests (Phases 1–3):

```bash
npm install
npm run typecheck
npm test
```

Team backend tests (Phase 4 Stage 1):

```bash
npm --prefix server install
npm --prefix server run typecheck
npm --prefix server test
```

All GitHub API extension tests use mocked `IHttpTransport` and in-memory `ISecretStore`. All Stage 1 server tests run without Docker or a live database using `InMemoryTeamRepository` and a mocked `pg.Pool` (plus an optional live PostgreSQL test suite skipped unless `GITGUARD_TEST_DATABASE_URL` is set).

## PostgreSQL Setup (Local or Managed)

1. Create a PostgreSQL 14+ database (for example, `gitguardx_team`) and user on a local PostgreSQL installation or managed Postgres provider (Docker is not required).
2. Configure environment variables from `server/.env.example`:
   ```bash
   cp server/.env.example server/.env
   # Set DATABASE_URL, DATABASE_SSL (require/verify-full for managed Postgres), and a random 32+ char SESSION_SIGNING_SECRET
   ```
3. Compile and apply SQL migrations:
   ```bash
   npm --prefix server run compile
   npm --prefix server run migrate
   ```
4. Start the Stage 1 team server:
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
3. Click **Connect GitHub**, connect via OAuth Device Flow (with `gitguard.github.oauthClientId` configured) or a Personal Access Token, and verify:
   - **GitHub Connection** shows your account, method, and scopes (never your token).
   - **Repository Information** shows owner/repo, visibility, default branch, and opens GitHub when clicking **Open**.
   - **Remote Branches** lists remote branches and highlights the active branch match.
   - **Pull Requests** displays open PRs and current-branch PRs with draft, review, and check indicators.
   - **GitHub API Commit History** loads commits and paginates with **Previous** / **Next**.
4. Test **Disconnect**, invalid/revoked tokens, non-GitHub remotes (e.g., GitLab), and rate-limit/offline error handling.

### Phase 4 — Team Collaboration (Stage 1: Backend Foundation)
- Standalone TypeScript backend in `server/` using Node's built-in `node:http` (no external HTTP framework) and `pg` (`PostgreSQL`).
- Repository abstraction (`ITeamRepository`) with `PostgresTeamRepository` (parameterized queries + `FOR UPDATE` transactional invite locking) and `InMemoryTeamRepository` for automated tests without a running PostgreSQL server.
- Short-lived HMAC-SHA256 signed & revokable team session tokens (`team_sessions`), multi-instance developer tracking (`clientInstanceId`), hashed single/bounded-use invites (`SHA-256`), RBAC (`admin` / `member`), workspace isolation, explicit Pause Sharing & Leave Workspace endpoints, and source-code/diff field rejection.

---

## Known Limitations

- **Antigravity IDE Live Verification Pending:** Automated tests use mocked HTTP transports and in-memory secret storage; Extension Development Host (`F5`) testing with live GitHub repositories and `vscode.SecretStorage` has not yet been executed from this terminal session.
- **GitHub.com Host Scope:** `parseGitHubRemoteUrl` currently targets `github.com` rather than custom GitHub Enterprise Server domains.
- **Branch & PR Display Caps:** Remote branches list up to 50 fetched branches (20 rendered in the sidebar); PR review/check enrichment is capped at the top 5 PRs per refresh to conserve API rate limit.
- **No Conflict Prediction Yet:** Phase 3 monitors GitHub metadata and PRs only; overlapping file detection and isolated merge testing belong to Phase 5.

### Phase 4 — Team Collaboration (Stage 1: Backend Foundation)
- Standalone TypeScript backend in `server/` using Node's built-in `node:http` (no external HTTP framework) and `pg` (`PostgreSQL`).
- Repository abstraction (`ITeamRepository`) with `PostgresTeamRepository` (parameterized queries + `FOR UPDATE` transactional invite locking) and `InMemoryTeamRepository` for automated tests without a running PostgreSQL server.
- Short-lived HMAC-SHA256 signed & revokable team session tokens (`team_sessions`), multi-instance developer tracking (`clientInstanceId`), hashed single/bounded-use invites (`SHA-256`), RBAC (`admin` / `member`), workspace isolation, explicit Pause Sharing & Leave Workspace endpoints, and source-code/diff field rejection.

---

## Remaining Roadmap

- **Phase 4 — Team Collaboration (Remaining Stages):** Stage 2 (WebSocket gateway, presence heartbeats, overlap engine, retention cleanup), Stage 3 (Extension `src/team/` client & commands), Stage 4 (opt-in activity publishing & HMAC blind indexing), and Stage 5 (dashboard integration).
- **Phase 5 — Conflict Intelligence:** Overlapping file detection, isolated temporary worktree merge testing, risk classification (`LOW`, `MEDIUM`, `HIGH`, `BLOCKED`), and safe next-action guidance.
- **Phase 6 — Testing & Release:** Extension host integration tests, security review, performance optimization, and `.vsix` packaging.
