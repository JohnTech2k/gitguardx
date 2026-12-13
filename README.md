# GitGuard

**Detect early. Collaborate intelligently. Push confidently.**

GitGuard is an Antigravity IDE (VS Code-compatible) extension designed to help individual developers and engineering teams monitor Git repository state, coordinate branches, and prevent merge conflicts before they happen.

> **Current Stage:** Phase 2 — Git Monitoring Engine (compiled and unit/integration-tested in Node; Extension Development Host / Antigravity IDE UI verification pending manual launch in the IDE).

---

## Implemented Capabilities

### Phase 1 — Extension Foundation
- Automatic Git repository detection (`git rev-parse --show-toplevel`) and detached HEAD / unborn branch handling.
- Activity Bar sidebar container (`gitguard.dashboard`) with dark theme and CSP-hardened Webview rendering.
- Status bar indicator with quick-open dashboard command.

### Phase 2 — Git Monitoring Engine
- **Detailed Working-Tree Monitoring:** Parses NUL-delimited `git status --porcelain=v2 --branch -z` output to classify modified, added, deleted, renamed (`originalPath -> path`), untracked, staged, unstaged, and merge-conflicted files.
- **Outgoing Commit Detection:** Inspects `@{upstream}..HEAD` using structured ASCII-delimited `git log` records to report unpushed commit counts and recent outgoing commit messages without auto-pushing.
- **Incoming Commit Detection & Safe Fetch:** Safely executes `git fetch <remote> --prune --no-tags --quiet` with a 10-second timeout and `GIT_TERMINAL_PROMPT=0` (never pulls, merges, or rebases automatically), then inspects `HEAD..@{upstream}`. Offline, auth, and timeout errors are caught gracefully with credentials redacted.
- **Configurable Push & Sync Reminders:** Evaluates unpushed commits, branch divergence/lag, missing upstream tracking, and long-pending uncommitted changes. Deduplicates unchanged reminder states and throttles IDE popups by configured cooldown frequency.
- **Debounced Automatic Refresh:** `RefreshController` debounces workspace/file/`.git` metadata events, coalesces overlapping runs, and ignores tab switches within the same repository folder.
- **6-Section Dashboard:**
  1. Repository Overview
  2. Branch & Upstream
  3. Working-Tree Changes
  4. Incoming & Outgoing Commits
  5. Recent Commit Activity
  6. Push Reminders

---

## Configuration Settings

Configure under **Settings → Extensions → GitGuard** (`gitguard.*`):

| Setting | Default | Description |
| :--- | :--- | :--- |
| `gitguard.reminders.enabled` | `true` | Enable or disable reminder popup notifications. |
| `gitguard.reminders.frequencyMinutes` | `30` | Minimum minutes between popup notifications. |
| `gitguard.reminders.pendingChangesThresholdMinutes` | `30` | Minutes uncommitted changes can stay pending before reminding. |
| `gitguard.reminders.unpushedCommitThreshold` | `1` | Minimum unpushed commits before reminding. |
| `gitguard.fetch.autoFetchOnRefresh` | `true` | Automatically run safe remote fetch on startup/manual refresh when due. |
| `gitguard.fetch.intervalMinutes` | `5` | Minimum minutes between automatic remote fetches. |

Commands:
- `gitguard.refresh` — **GitGuard: Refresh Repository Status**
- `gitguard.fetch` — **GitGuard: Fetch Remote Updates**
- `gitguard.openDashboard` — **GitGuard: Open Dashboard**

---

## Environment & Compatibility

- **Target Host:** Antigravity IDE (`ANTIGRAVITY_VSCODE_HOST=1`), VS Code-compatible extension host (`engines.vscode: ^1.85.0`).
- **Runtime Observed:** Ubuntu 24.04.5 LTS, Node.js `v18.19.1`, npm `9.2.0`, Git `2.43.0`.
- **Node.js Note:** Node 18 reached EOL in April 2025; Phase 2 maintains Node 18.19.1 compatibility with zero runtime npm dependencies (`typescript@5.9.3`, `@types/node@^18.19.0`, `@types/vscode@^1.85.0`). Upgrading to Node 20 or 22 LTS is recommended for Phases 3–6.

---

## Project Structure

```text
Gitguard/
├── .vscode/
│   ├── launch.json                  # Extension Development Host launch config (F5)
│   └── tasks.json                   # Default TypeScript build task
├── media/
│   └── gitguard-icon.svg            # Activity Bar vector icon
├── src/
│   ├── extension.ts                 # Extension activation, settings, watchers, commands
│   ├── git/
│   │   ├── gitExecutor.ts           # Safe Git CLI execution (execFile) & credential redaction
│   │   └── gitRepositoryDetector.ts # Porcelain v2 parser, commit logs, safe fetch
│   ├── monitoring/
│   │   ├── pushReminderService.ts   # Reminder evaluation, deduplication, throttling
│   │   └── refreshController.ts     # Debounced & coalesced refresh coordinator
│   ├── types/
│   │   └── git.ts                   # Strict TypeScript domain models
│   ├── ui/
│   │   ├── sidebarProvider.ts       # 6-section WebviewViewProvider dashboard
│   │   └── statusBarController.ts   # Status bar branch, change, & sync summary
│   └── utils/
│       └── html.ts                  # HTML escaping and CSP nonce generation
├── test/
│   ├── gitRepositoryDetector.test.ts # Porcelain v2 & local repo tests
│   ├── phase2Monitoring.test.ts     # Remote fetch, reminders, & refresh controller tests
│   └── simpleSmoke.test.ts          # End-to-end sample repository smoke test
├── package.json
├── tsconfig.json
├── .vscodeignore
└── README.md
```

---

## Build & Test

```bash
npm install
npm run typecheck
npm test
```

## Manual Testing Inside Antigravity IDE

1. Open `/home/johnson/Documents/Projects/Gitguard` in Antigravity IDE.
2. Press `F5` to launch the **Extension Development Host**.
3. Open a local Git repository with a remote upstream and open the **GitGuard** sidebar:
   - Edit, add, rename, or delete files and confirm Section 3 (**Working-Tree Changes**) updates automatically.
   - Make a local unpushed commit and confirm Section 4 (**Outgoing**) and Section 6 (**Push Reminders**) update without auto-pushing.
   - Push a commit from another clone or remote, click **Fetch**, and confirm **Incoming** commits and behind counts appear without modifying local files.
   - Disconnect network or test a failing remote and confirm local status still renders with a sanitized fetch warning.
   - Toggle `gitguard.reminders.*` settings and confirm reminder notifications respect cooldown and disablement.

---

## Remaining Roadmap

- **Phase 3 — GitHub Integration:** `vscode.SecretStorage` auth, repository/remote branch metadata, PR monitoring, and commit history.
- **Phase 4 — Team Collaboration:** Opt-in team workspaces, developer presence, branch mapping, and live team updates (PostgreSQL + WebSockets).
- **Phase 5 — Conflict Intelligence:** Overlapping file detection, isolated temporary worktree merge testing, risk classification (`LOW`, `MEDIUM`, `HIGH`, `BLOCKED`), and safe next-action guidance.
- **Phase 6 — Testing & Release:** Extension host integration tests, security review, performance optimization, and `.vsix` packaging.
