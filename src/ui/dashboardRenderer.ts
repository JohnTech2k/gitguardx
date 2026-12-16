import {
  CommitEntry,
  DashboardViewModel,
  PushReminder,
  RepositorySnapshot,
  WorkingTreeFileChange,
  WorkspaceGitState,
} from '../types/git';
import {
  GitHubCommitHistoryPage,
  GitHubConnectionState,
  GitHubDashboardData,
  GitHubPullRequest,
} from '../types/github';
import { escapeHtml } from '../utils/html';
import { TEAM_SECTION_IDS, renderTeamCollaborationSections } from './teamDashboardRenderer';

const MAX_DISPLAY_FILES = 50;
const MAX_DISPLAY_BRANCHES = 20;

/**
 * Renders the complete GitGuard sidebar HTML document with strict CSP and escaped untrusted values.
 */
export function renderDashboardHtml(
  cspSource: string,
  nonce: string,
  model: DashboardViewModel,
): string {
  const localBody =
    model.state.kind === 'ready'
      ? renderRepositoryDashboard(model.state.repository, model.reminders, model.remindersEnabled)
      : renderNonReadyState(model.state);

  const githubBody = model.github ? renderGitHubSections(model.github) : '';
  const teamBody = model.teamDashboard ? renderTeamCollaborationSections(model.teamDashboard) : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
  <title>GuitGuardX Dashboard</title>
  <style nonce="${nonce}">
    :root {
      --gg-bg: var(--vscode-sideBar-background, #0d1117);
      --gg-surface: color-mix(in srgb, var(--vscode-editor-background, #161b22) 86%, #38bdf8 14%);
      --gg-surface-muted: color-mix(in srgb, var(--vscode-editor-background, #161b22) 94%, #ffffff 6%);
      --gg-border: color-mix(in srgb, var(--vscode-panel-border, #30363d) 75%, #38bdf8 25%);
      --gg-text: var(--vscode-foreground, #e6edf3);
      --gg-muted: var(--vscode-descriptionForeground, #8b949e);
      --gg-accent: #38bdf8;
      --gg-ok: #22c55e;
      --gg-warn: #f59e0b;
      --gg-danger: #ef4444;
      --gg-purple: #a78bfa;
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      padding: 12px;
      background: var(--gg-bg);
      color: var(--gg-text);
      font-family: var(--vscode-font-family, system-ui, -apple-system, sans-serif);
      font-size: 12px;
      line-height: 1.45;
    }

    .header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 12px;
      padding-bottom: 10px;
      border-bottom: 1px solid var(--gg-border);
    }

    .brand-title {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 13px;
      font-weight: 700;
      letter-spacing: 0.03em;
      text-transform: uppercase;
    }

    .brand-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--gg-accent);
      box-shadow: 0 0 8px var(--gg-accent);
      flex-shrink: 0;
    }

    .tagline {
      margin: 3px 0 0;
      color: var(--gg-muted);
      font-size: 11px;
    }

    .header-actions, .inline-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      flex-shrink: 0;
    }

    .action-btn {
      border: 1px solid var(--gg-border);
      background: var(--gg-surface-muted);
      color: var(--gg-text);
      border-radius: 6px;
      padding: 4px 8px;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
    }

    .action-btn:hover {
      border-color: var(--gg-accent);
      color: var(--gg-accent);
    }

    .action-btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }

    .action-btn-primary {
      border-color: color-mix(in srgb, var(--gg-accent) 55%, transparent);
      color: var(--gg-accent);
    }

    .group-divider {
      margin: 14px 0 8px;
      padding-top: 10px;
      border-top: 1px solid var(--gg-border);
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.1em;
      text-transform: uppercase;
      color: var(--gg-muted);
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .card {
      background: var(--gg-surface-muted);
      border: 1px solid var(--gg-border);
      border-radius: 8px;
      padding: 11px;
      margin-bottom: 10px;
    }

    .card-hero {
      background: linear-gradient(155deg, var(--gg-surface) 0%, var(--gg-surface-muted) 100%);
    }

    .section-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 8px;
    }

    .section-label {
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--gg-accent);
      margin: 0;
    }

    .kv-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 3px 0;
    }

    .kv-label {
      color: var(--gg-muted);
      font-size: 11px;
      flex-shrink: 0;
    }

    .kv-value {
      font-weight: 600;
      text-align: right;
      word-break: break-word;
    }

    .mono {
      font-family: var(--vscode-editor-font-family, ui-monospace, SFMono-Regular, monospace);
    }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.03em;
      border: 1px solid transparent;
      white-space: nowrap;
    }

    .pill-ok {
      color: var(--gg-ok);
      background: color-mix(in srgb, var(--gg-ok) 14%, transparent);
      border-color: color-mix(in srgb, var(--gg-ok) 40%, transparent);
    }

    .pill-warn {
      color: var(--gg-warn);
      background: color-mix(in srgb, var(--gg-warn) 14%, transparent);
      border-color: color-mix(in srgb, var(--gg-warn) 40%, transparent);
    }

    .pill-danger {
      color: var(--gg-danger);
      background: color-mix(in srgb, var(--gg-danger) 14%, transparent);
      border-color: color-mix(in srgb, var(--gg-danger) 40%, transparent);
    }

    .pill-info {
      color: var(--gg-accent);
      background: color-mix(in srgb, var(--gg-accent) 14%, transparent);
      border-color: color-mix(in srgb, var(--gg-accent) 40%, transparent);
    }

    .pill-merged {
      color: var(--gg-purple);
      background: color-mix(in srgb, var(--gg-purple) 14%, transparent);
      border-color: color-mix(in srgb, var(--gg-purple) 40%, transparent);
    }

    .pill-muted {
      color: var(--gg-muted);
      background: color-mix(in srgb, var(--gg-muted) 12%, transparent);
      border-color: color-mix(in srgb, var(--gg-muted) 32%, transparent);
    }

    .metrics-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 5px;
      margin-top: 6px;
      margin-bottom: 8px;
    }

    .metric-box {
      background: color-mix(in srgb, var(--gg-bg) 75%, transparent);
      border: 1px solid color-mix(in srgb, var(--gg-border) 65%, transparent);
      border-radius: 6px;
      padding: 6px 5px;
      text-align: center;
    }

    .metric-count { font-size: 13px; font-weight: 700; line-height: 1.1; }
    .metric-name { font-size: 9px; color: var(--gg-muted); margin-top: 2px; }

    .item-list {
      margin: 6px 0 0;
      padding: 0;
      list-style: none;
      display: flex;
      flex-direction: column;
      gap: 5px;
    }

    .file-row, .branch-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 4px 6px;
      border-radius: 5px;
      background: color-mix(in srgb, var(--gg-bg) 65%, transparent);
      border: 1px solid color-mix(in srgb, var(--gg-border) 45%, transparent);
    }

    .file-left { display: flex; align-items: center; gap: 6px; min-width: 0; }

    .status-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 18px;
      height: 18px;
      border-radius: 4px;
      font-size: 10px;
      font-weight: 700;
      flex-shrink: 0;
    }

    .badge-modified { color: var(--gg-warn); background: color-mix(in srgb, var(--gg-warn) 18%, transparent); }
    .badge-added { color: var(--gg-ok); background: color-mix(in srgb, var(--gg-ok) 18%, transparent); }
    .badge-deleted { color: var(--gg-danger); background: color-mix(in srgb, var(--gg-danger) 18%, transparent); }
    .badge-renamed { color: var(--gg-accent); background: color-mix(in srgb, var(--gg-accent) 18%, transparent); }
    .badge-untracked { color: var(--gg-muted); background: color-mix(in srgb, var(--gg-muted) 18%, transparent); }
    .badge-conflicted { color: var(--gg-danger); background: color-mix(in srgb, var(--gg-danger) 28%, transparent); }

    .file-path { font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .file-scope { font-size: 9px; color: var(--gg-muted); flex-shrink: 0; }

    .commit-row, .pr-row {
      padding: 6px 8px;
      border-radius: 6px;
      background: color-mix(in srgb, var(--gg-bg) 65%, transparent);
      border: 1px solid color-mix(in srgb, var(--gg-border) 45%, transparent);
    }

    .commit-top, .pr-top {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 6px;
    }

    .commit-hash { color: var(--gg-accent); font-size: 10px; font-weight: 700; flex-shrink: 0; }
    .commit-subject {
      font-size: 11px;
      font-weight: 500;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
    }

    .commit-meta, .pr-meta { margin-top: 3px; font-size: 10px; color: var(--gg-muted); }

    .pr-badges {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      margin-top: 5px;
    }

    .subsection-title {
      margin: 8px 0 4px;
      font-size: 10px;
      font-weight: 700;
      color: var(--gg-muted);
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }

    .reminder-card {
      padding: 7px 8px;
      border-radius: 6px;
      border: 1px solid var(--gg-border);
      background: color-mix(in srgb, var(--gg-bg) 70%, transparent);
      margin-top: 6px;
    }

    .reminder-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin-bottom: 3px;
    }

    .reminder-title { font-weight: 700; font-size: 11px; }
    .reminder-msg { margin: 0 0 3px; font-size: 11px; }
    .reminder-action { margin: 0; font-size: 10px; color: var(--gg-muted); }

    .muted-note { margin: 4px 0 0; color: var(--gg-muted); font-size: 11px; }

    .warn-note, .error-note {
      margin: 6px 0 0;
      padding: 6px 8px;
      border-radius: 5px;
      font-size: 10px;
      word-break: break-word;
    }

    .warn-note {
      color: var(--gg-warn);
      background: color-mix(in srgb, var(--gg-warn) 12%, transparent);
      border: 1px solid color-mix(in srgb, var(--gg-warn) 35%, transparent);
    }

    .error-note {
      color: var(--gg-danger);
      background: color-mix(in srgb, var(--gg-danger) 12%, transparent);
      border: 1px solid color-mix(in srgb, var(--gg-danger) 35%, transparent);
    }

    .path-box {
      margin-top: 8px;
      padding-top: 7px;
      border-top: 1px solid color-mix(in srgb, var(--gg-border) 55%, transparent);
      color: var(--gg-muted);
      font-size: 10px;
      word-break: break-all;
    }

    .pagination-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-top: 8px;
      padding-top: 6px;
      border-top: 1px solid color-mix(in srgb, var(--gg-border) 45%, transparent);
    }

    .empty-title { font-size: 13px; font-weight: 700; margin: 0 0 6px; }
    .footer-meta { margin-top: 6px; text-align: right; font-size: 10px; color: var(--gg-muted); }

    .team-row {
      padding: 6px 8px;
      border-radius: 6px;
      background: color-mix(in srgb, var(--gg-bg) 65%, transparent);
      border: 1px solid color-mix(in srgb, var(--gg-border) 45%, transparent);
    }

    .team-row-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }

    .team-identity {
      font-size: 11px;
      font-weight: 600;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .team-row-meta {
      margin-top: 3px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-size: 10px;
      color: var(--gg-muted);
      flex-wrap: wrap;
    }

    .muted-inline { color: var(--gg-muted); }

    .instance-list {
      margin-top: 4px;
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
    }

    .instance-chip {
      font-size: 9px;
      padding: 2px 6px;
      border-radius: 4px;
      background: color-mix(in srgb, var(--gg-surface-muted) 80%, transparent);
      border: 1px solid color-mix(in srgb, var(--gg-border) 55%, transparent);
      color: var(--gg-muted);
    }

    .overlap-card {
      border-color: color-mix(in srgb, var(--gg-warn) 45%, transparent);
    }

    .disclosure-box {
      margin-top: 8px;
      padding: 6px 8px;
      border-radius: 6px;
      background: color-mix(in srgb, var(--gg-bg) 60%, transparent);
      border: 1px solid color-mix(in srgb, var(--gg-border) 45%, transparent);
    }

    .disclosure-list {
      margin: 4px 0 0;
      padding-left: 16px;
      font-size: 10px;
      color: var(--gg-muted);
    }

    .disclosure-list li { margin: 2px 0; }
  </style>
</head>
<body>
  <header class="header">
    <div>
      <div class="brand-title">
        <span class="brand-dot"></span>
        <span>GuitGuardX</span>
      </div>
      <p class="tagline">Detect early. Collaborate intelligently. Push confidently.</p>
    </div>
    <div class="header-actions">
      <button class="action-btn" type="button" data-action="fetch" title="Safely fetch remote updates (no merge/pull)">Fetch</button>
      <button class="action-btn" type="button" data-action="refresh" title="Refresh Git status">Refresh</button>
    </div>
  </header>

  ${localBody}
  ${githubBody}
  <div id="gg-team-root">${teamBody}</div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const ALLOWED_TEAM_SECTIONS = new Set(${JSON.stringify(TEAM_SECTION_IDS)});

    document.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target.closest('button') : null;
      if (!target) return;

      const action = target.getAttribute('data-action');
      if (action === 'openExternalUrl') {
        const url = target.getAttribute('data-external-url');
        if (url) {
          vscode.postMessage({ type: 'openExternalUrl', url });
        }
        return;
      }

      if (action === 'loadCommitPage') {
        const page = Number.parseInt(target.getAttribute('data-page') || '1', 10);
        vscode.postMessage({ type: 'loadCommitPage', page });
        return;
      }

      if (action) {
        vscode.postMessage({ type: action });
      }
    });

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object' || msg.type !== 'teamSectionPatch') {
        return;
      }
      const patches = msg.patches;
      if (!patches || typeof patches !== 'object') {
        return;
      }
      for (const [sectionId, html] of Object.entries(patches)) {
        if (ALLOWED_TEAM_SECTIONS.has(sectionId) && typeof html === 'string') {
          const el = document.getElementById(sectionId);
          if (el) {
            el.innerHTML = html;
          }
        }
      }
      const modeBadge = document.querySelector('#gg-team-root > .group-divider > .pill');
      if (modeBadge && typeof msg.teamEnabled === 'boolean') {
        modeBadge.textContent = msg.teamEnabled ? 'Team Mode' : 'Team Off';
        modeBadge.className = msg.teamEnabled ? 'pill pill-info' : 'pill pill-muted';
      }
    });
  </script>
</body>
</html>`;
}

function renderRepositoryDashboard(
  repo: RepositorySnapshot,
  reminders: readonly PushReminder[],
  remindersEnabled: boolean,
): string {
  const { workingTree, remote } = repo;
  const ahead = remote.aheadCount ?? 0;
  const behind = remote.behindCount ?? 0;

  let healthPill = '<span class="pill pill-ok">Clean</span>';
  if (workingTree.conflictedCount > 0) {
    healthPill = '<span class="pill pill-danger">Conflicts Present</span>';
  } else if (ahead > 0 && behind > 0) {
    healthPill = '<span class="pill pill-danger">Diverged</span>';
  } else if (!workingTree.isClean) {
    healthPill = `<span class="pill pill-warn">${workingTree.totalChangedCount} Changed</span>`;
  } else if (behind > 0) {
    healthPill = `<span class="pill pill-warn">${behind} Behind</span>`;
  } else if (ahead > 0) {
    healthPill = `<span class="pill pill-info">${ahead} Unpushed</span>`;
  }

  const branchBadge =
    repo.branchState === 'detached'
      ? '<span class="pill pill-warn">Detached</span>'
      : repo.branchState === 'unborn'
        ? '<span class="pill pill-info">Initial</span>'
        : '';

  const upstreamLabel = remote.upstreamName
    ? escapeHtml(remote.upstreamName)
    : remote.hasRemote
      ? `No upstream (${escapeHtml(remote.remoteName ?? 'remote')} configured)`
      : 'Local only (no remote)';

  const syncPill = remote.upstreamName
    ? ahead > 0 && behind > 0
      ? `<span class="pill pill-danger">↑${ahead} ↓${behind} Diverged</span>`
      : behind > 0
        ? `<span class="pill pill-warn">↑${ahead} ↓${behind}</span>`
        : ahead > 0
          ? `<span class="pill pill-info">↑${ahead} ↓${behind}</span>`
          : '<span class="pill pill-ok">Up to date</span>'
    : '<span class="pill pill-info">No Upstream</span>';

  const fetchNotice =
    remote.fetchStatus.state === 'failed' && remote.fetchStatus.errorMessage
      ? `<p class="warn-note">Remote fetch unavailable: ${escapeHtml(remote.fetchStatus.errorMessage)}</p>`
      : remote.fetchStatus.lastSuccessIso
        ? `<p class="muted-note">Last remote fetch: ${escapeHtml(new Date(remote.fetchStatus.lastSuccessIso).toLocaleTimeString())}</p>`
        : '';

  const headLabel = repo.headCommitShort ? escapeHtml(repo.headCommitShort) : 'No commits yet';
  const checkedTime = escapeHtml(new Date(repo.detectedAtIso).toLocaleTimeString());

  return `
  <section class="card card-hero" aria-label="Repository overview">
    <div class="section-header">
      <h2 class="section-label">1. Repository Overview</h2>
      ${healthPill}
    </div>
    <div class="kv-row">
      <span class="kv-label">Repository</span>
      <span class="kv-value">${escapeHtml(repo.repositoryName)}</span>
    </div>
    <div class="kv-row">
      <span class="kv-label">HEAD Commit</span>
      <span class="kv-value mono">${headLabel}</span>
    </div>
    <div class="path-box mono" title="${escapeHtml(repo.repositoryRoot)}">
      ${escapeHtml(repo.repositoryRoot)}
    </div>
  </section>

  <section class="card" aria-label="Current branch and upstream">
    <div class="section-header">
      <h2 class="section-label">2. Branch &amp; Upstream</h2>
      ${syncPill}
    </div>
    <div class="kv-row">
      <span class="kv-label">Current Branch</span>
      <span class="kv-value mono">${escapeHtml(repo.branchName)} ${branchBadge}</span>
    </div>
    <div class="kv-row">
      <span class="kv-label">Upstream</span>
      <span class="kv-value mono">${upstreamLabel}</span>
    </div>
    ${fetchNotice}
  </section>

  <section class="card" aria-label="Working tree changes">
    <div class="section-header">
      <h2 class="section-label">3. Working-Tree Changes</h2>
      <span class="pill ${workingTree.isClean ? 'pill-ok' : 'pill-warn'}">${workingTree.totalChangedCount} Files</span>
    </div>
    <div class="metrics-grid">
      <div class="metric-box"><div class="metric-count">${workingTree.stagedCount}</div><div class="metric-name">Staged</div></div>
      <div class="metric-box"><div class="metric-count">${workingTree.unstagedCount}</div><div class="metric-name">Unstaged</div></div>
      <div class="metric-box"><div class="metric-count">${workingTree.modifiedCount}</div><div class="metric-name">Modified</div></div>
      <div class="metric-box"><div class="metric-count">${workingTree.addedCount}</div><div class="metric-name">Added</div></div>
      <div class="metric-box"><div class="metric-count">${workingTree.deletedCount}</div><div class="metric-name">Deleted</div></div>
      <div class="metric-box"><div class="metric-count">${workingTree.renamedCount}</div><div class="metric-name">Renamed</div></div>
      <div class="metric-box"><div class="metric-count">${workingTree.untrackedCount}</div><div class="metric-name">Untracked</div></div>
      <div class="metric-box"><div class="metric-count">${workingTree.conflictedCount}</div><div class="metric-name">Conflicts</div></div>
    </div>
    ${renderFileList(workingTree.files)}
  </section>

  <section class="card" aria-label="Incoming and outgoing commits">
    <div class="section-header">
      <h2 class="section-label">4. Incoming &amp; Outgoing Commits</h2>
      <span class="pill pill-info">↑${ahead} / ↓${behind}</span>
    </div>
    ${renderIncomingOutgoing(repo)}
  </section>

  <section class="card" aria-label="Recent commit activity">
    <div class="section-header">
      <h2 class="section-label">5. Local Recent Commit Activity</h2>
      <span class="pill pill-info">${repo.recentCommits.length}</span>
    </div>
    ${renderLocalCommitList(repo.recentCommits, 'No local commits recorded yet.')}
  </section>

  <section class="card" aria-label="Push reminders">
    <div class="section-header">
      <h2 class="section-label">6. Push Reminders</h2>
      <button class="action-btn" type="button" data-action="openSettings" title="Configure GuitGuardX reminders">Configure</button>
    </div>
    ${renderReminders(reminders, remindersEnabled)}
  </section>

  <div class="footer-meta">Local status checked: ${checkedTime}</div>`;
}

function renderGitHubSections(github: GitHubDashboardData): string {
  const refreshDisabled = github.isLoading ? 'disabled' : '';
  const rateBadge =
    github.rateLimitRemaining !== null
      ? `<span class="pill pill-info" title="GitHub API remaining quota">${github.rateLimitRemaining} API left</span>`
      : '';

  return `
  <div class="group-divider">
    <span>GitHub Intelligence</span>
    <div class="inline-actions">
      ${rateBadge}
      <button class="action-btn" type="button" data-action="refreshGitHub" ${refreshDisabled}>Sync GitHub</button>
    </div>
  </div>

  ${renderGitHubConnectionCard(github.auth)}
  ${renderGitHubRepoCard(github)}
  ${renderGitHubBranchesCard(github)}
  ${renderGitHubPullRequestsCard(github)}
  ${renderGitHubCommitsCard(github)}`;
}

function renderGitHubConnectionCard(auth: GitHubConnectionState): string {
  let badge = '<span class="pill pill-warn">Disconnected</span>';
  let details = '<p class="muted-note">Connect GitHub to inspect repository metadata, branches, pull requests, and commit history.</p>';
  let actions = `
    <button class="action-btn action-btn-primary" type="button" data-action="connectGitHub">Connect GitHub</button>`;

  if (auth.status === 'connecting') {
    badge = '<span class="pill pill-info">Connecting...</span>';
    details = `<p class="muted-note">${escapeHtml(auth.message)}</p>`;
    actions = '';
  } else if (auth.status === 'connected') {
    badge = '<span class="pill pill-ok">Connected</span>';
    const methodLabel = auth.authMethod === 'device-flow' ? 'OAuth Device Flow' : 'Personal Access Token';
    const scopesLabel = auth.scopes.length > 0 ? auth.scopes.join(', ') : 'fine-grained / default';
    details = `
      <div class="kv-row">
        <span class="kv-label">Account</span>
        <span class="kv-value mono">@${escapeHtml(auth.username)}${auth.displayName ? ` (${escapeHtml(auth.displayName)})` : ''}</span>
      </div>
      <div class="kv-row">
        <span class="kv-label">Auth Method</span>
        <span class="kv-value">${escapeHtml(methodLabel)}</span>
      </div>
      <div class="kv-row">
        <span class="kv-label">Scopes</span>
        <span class="kv-value mono">${escapeHtml(scopesLabel)}</span>
      </div>`;
    actions = `
      <button class="action-btn" type="button" data-action="checkGitHub">Check</button>
      <button class="action-btn" type="button" data-action="disconnectGitHub">Disconnect</button>`;
  } else if (auth.status === 'invalid') {
    badge = '<span class="pill pill-danger">Attention</span>';
    details = `<p class="error-note">${escapeHtml(auth.message)}</p>`;
    actions = `
      <button class="action-btn action-btn-primary" type="button" data-action="connectGitHub">Reconnect</button>
      <button class="action-btn" type="button" data-action="disconnectGitHub">Clear</button>`;
  } else if (auth.message) {
    details = `<p class="muted-note">${escapeHtml(auth.message)}</p>`;
  }

  return `
  <section class="card" aria-label="GitHub connection">
    <div class="section-header">
      <h2 class="section-label">GitHub Connection</h2>
      ${badge}
    </div>
    ${details}
    <div class="inline-actions" style="margin-top:8px;">
      ${actions}
    </div>
  </section>`;
}

function renderGitHubRepoCard(github: GitHubDashboardData): string {
  const { remoteDetection, repository, isLoading, errorMessage, auth } = github;

  if (remoteDetection.status === 'no-remotes' || remoteDetection.status === 'non-github-remotes' || remoteDetection.status === 'error') {
    return `
  <section class="card" aria-label="GitHub repository information">
    <div class="section-header">
      <h2 class="section-label">Repository Information</h2>
      <span class="pill pill-warn">Unavailable</span>
    </div>
    <p class="muted-note">${escapeHtml(remoteDetection.message)}</p>
  </section>`;
  }

  const remote = remoteDetection.primary;
  const openBtn = `<button class="action-btn" type="button" data-action="openExternalUrl" data-external-url="${escapeHtml(repository?.htmlUrl ?? `https://github.com/${remote.owner}/${remote.repo}`)}">Open</button>`;

  let statusContent = '';
  if (isLoading && !repository) {
    statusContent = '<p class="muted-note">Loading repository metadata from GitHub API...</p>';
  } else if (errorMessage && !repository) {
    statusContent = `<p class="error-note">${escapeHtml(errorMessage)}</p>`;
  } else if (!repository) {
    statusContent =
      auth.status === 'connected'
        ? '<p class="muted-note">Click Sync GitHub to load repository metadata.</p>'
        : '<p class="muted-note">Connect GitHub above to load full repository details.</p>';
  } else {
    const visClass = repository.visibility === 'private' ? 'pill-warn' : 'pill-info';
    const updatedLabel = repository.updatedAtIso
      ? escapeHtml(new Date(repository.updatedAtIso).toLocaleString())
      : 'Unknown';

    statusContent = `
      <div class="kv-row">
        <span class="kv-label">Visibility</span>
        <span class="pill ${visClass}">${escapeHtml(repository.visibility.toUpperCase())}</span>
      </div>
      <div class="kv-row">
        <span class="kv-label">Default Branch</span>
        <span class="kv-value mono">${escapeHtml(repository.defaultBranch)}</span>
      </div>
      <div class="kv-row">
        <span class="kv-label">Last Updated</span>
        <span class="kv-value">${updatedLabel}</span>
      </div>
      ${errorMessage ? `<p class="warn-note">${escapeHtml(errorMessage)}</p>` : ''}`;
  }

  return `
  <section class="card" aria-label="GitHub repository information">
    <div class="section-header">
      <h2 class="section-label">Repository Information</h2>
      ${openBtn}
    </div>
    <div class="kv-row">
      <span class="kv-label">Owner / Repo</span>
      <span class="kv-value mono">${escapeHtml(remote.owner)}/${escapeHtml(remote.repo)}</span>
    </div>
    <div class="kv-row">
      <span class="kv-label">Remote</span>
      <span class="kv-value mono">${escapeHtml(remote.remoteName)} (${escapeHtml(remote.protocol.toUpperCase())})</span>
    </div>
    ${statusContent}
    <div class="path-box mono">${escapeHtml(remote.sanitizedUrl)}</div>
  </section>`;
}

function renderGitHubBranchesCard(github: GitHubDashboardData): string {
  const repo = github.repository;
  if (!repo) {
    return `
  <section class="card" aria-label="Remote branches">
    <div class="section-header">
      <h2 class="section-label">Remote Branches</h2>
      <span class="pill pill-info">—</span>
    </div>
    <p class="muted-note">${github.isLoading ? 'Loading remote branches...' : 'Connect GitHub to inspect remote branches.'}</p>
  </section>`;
  }

  const matchRow = repo.matchingRemoteBranch
    ? `<div class="kv-row">
        <span class="kv-label">Current Branch Match</span>
        <span class="pill pill-ok mono">${escapeHtml(repo.matchingRemoteBranch.name)} @ ${escapeHtml(repo.matchingRemoteBranch.commitShaShort)}</span>
      </div>`
    : '<p class="muted-note">Active local branch does not currently match a branch on GitHub.</p>';

  const visibleBranches = repo.remoteBranches.slice(0, MAX_DISPLAY_BRANCHES);
  const branchItems = visibleBranches
    .map((branch) => {
      const badges = [
        branch.name === repo.defaultBranch ? '<span class="pill pill-info">default</span>' : '',
        branch.isProtected ? '<span class="pill pill-warn">protected</span>' : '',
      ]
        .filter(Boolean)
        .join(' ');

      return `
      <li class="branch-row">
        <span class="file-path mono">${escapeHtml(branch.name)}</span>
        <span class="inline-actions">${badges}<span class="file-scope mono">${escapeHtml(branch.commitShaShort)}</span></span>
      </li>`;
    })
    .join('');

  const overflow =
    repo.hasMoreBranches || repo.remoteBranches.length > MAX_DISPLAY_BRANCHES
      ? `<p class="muted-note">Showing ${visibleBranches.length}${repo.hasMoreBranches ? '+' : ` of ${repo.remoteBranches.length}`} remote branches.</p>`
      : '';

  return `
  <section class="card" aria-label="Remote branches">
    <div class="section-header">
      <h2 class="section-label">Remote Branches</h2>
      <span class="pill pill-info">${repo.remoteBranches.length}${repo.hasMoreBranches ? '+' : ''}</span>
    </div>
    ${matchRow}
    <ul class="item-list">${branchItems}</ul>
    ${overflow}
  </section>`;
}

function renderGitHubPullRequestsCard(github: GitHubDashboardData): string {
  const { openPullRequests, currentBranchPullRequests, isLoading, repository } = github;

  if (!repository) {
    return `
  <section class="card" aria-label="Pull requests">
    <div class="section-header">
      <h2 class="section-label">Pull Requests</h2>
      <span class="pill pill-info">—</span>
    </div>
    <p class="muted-note">${isLoading ? 'Loading pull requests...' : 'Connect GitHub to monitor pull requests.'}</p>
  </section>`;
  }

  const branchSection =
    currentBranchPullRequests.length > 0
      ? `<div class="subsection-title">Current Branch PRs (${currentBranchPullRequests.length})</div>
         <ul class="item-list">${currentBranchPullRequests.map(renderPullRequestRow).join('')}</ul>`
      : '<p class="muted-note">No pull request associated with the active local branch.</p>';

  const otherOpen = openPullRequests.filter((pr) => !pr.matchesCurrentBranch);
  const openSection =
    otherOpen.length > 0
      ? `<div class="subsection-title">Other Open PRs (${otherOpen.length})</div>
         <ul class="item-list">${otherOpen.map(renderPullRequestRow).join('')}</ul>`
      : openPullRequests.length === 0
        ? '<p class="muted-note">No open pull requests in this repository.</p>'
        : '';

  return `
  <section class="card" aria-label="Pull requests">
    <div class="section-header">
      <h2 class="section-label">Pull Requests</h2>
      <span class="pill pill-info">${openPullRequests.length} Open</span>
    </div>
    ${branchSection}
    ${openSection}
  </section>`;
}

function renderPullRequestRow(pr: GitHubPullRequest): string {
  const stateClass =
    pr.state === 'merged' ? 'pill-merged' : pr.state === 'closed' ? 'pill-danger' : 'pill-ok';

  const reviewClass =
    pr.reviewStatus === 'approved'
      ? 'pill-ok'
      : pr.reviewStatus === 'changes_requested'
        ? 'pill-danger'
        : 'pill-warn';

  const checkClass =
    pr.checkStatus === 'success'
      ? 'pill-ok'
      : pr.checkStatus === 'failure'
        ? 'pill-danger'
        : pr.checkStatus === 'pending'
          ? 'pill-warn'
          : 'pill-info';

  const updatedDate = escapeHtml(new Date(pr.updatedAtIso).toLocaleDateString());

  return `
  <li class="pr-row">
    <div class="pr-top">
      <span class="commit-hash mono">#${pr.number}</span>
      <span class="commit-subject" title="${escapeHtml(pr.title)}">${escapeHtml(pr.title)}</span>
      <button class="action-btn" type="button" data-action="openExternalUrl" data-external-url="${escapeHtml(pr.htmlUrl)}">Open</button>
    </div>
    <div class="pr-meta">
      @${escapeHtml(pr.author)} · <span class="mono">${escapeHtml(pr.sourceBranch)} → ${escapeHtml(pr.targetBranch)}</span> · ${updatedDate}
    </div>
    <div class="pr-badges">
      <span class="pill ${stateClass}">${escapeHtml(pr.state.toUpperCase())}</span>
      ${pr.isDraft ? '<span class="pill pill-warn">DRAFT</span>' : ''}
      ${pr.reviewStatus !== 'unknown' ? `<span class="pill ${reviewClass}">Review: ${escapeHtml(pr.reviewStatus.replace(/_/g, ' '))}</span>` : ''}
      ${pr.checkStatus !== 'unknown' ? `<span class="pill ${checkClass}">Checks: ${escapeHtml(pr.checkStatus)}</span>` : ''}
    </div>
  </li>`;
}

function renderGitHubCommitsCard(github: GitHubDashboardData): string {
  const history = github.commitHistory;
  if (!history) {
    return `
  <section class="card" aria-label="GitHub commit history">
    <div class="section-header">
      <h2 class="section-label">GitHub API Commit History</h2>
      <span class="pill pill-info">—</span>
    </div>
    <p class="muted-note">${github.isLoading ? 'Loading GitHub commit history...' : 'Connect GitHub to browse remote commit history.'}</p>
  </section>`;
  }

  return `
  <section class="card" aria-label="GitHub commit history">
    <div class="section-header">
      <h2 class="section-label">GitHub API Commit History</h2>
      <span class="pill pill-info">${escapeHtml(history.branchName ?? 'default')} · Page ${history.page}</span>
    </div>
    ${renderGitHubCommitList(history)}
  </section>`;
}

function renderGitHubCommitList(history: GitHubCommitHistoryPage): string {
  if (history.commits.length === 0) {
    return '<p class="muted-note">No commits returned by GitHub API for this branch.</p>';
  }

  const items = history.commits
    .map((commit) => {
      const dateStr = commit.authoredAtIso
        ? escapeHtml(new Date(commit.authoredAtIso).toLocaleDateString())
        : 'Unknown date';
      const authorLabel = commit.authorLogin
        ? `${commit.authorName} (@${commit.authorLogin})`
        : commit.authorName;

      return `
      <li class="commit-row">
        <div class="commit-top">
          <span class="commit-hash mono">${escapeHtml(commit.shortSha)}</span>
          <span class="commit-subject" title="${escapeHtml(commit.message)}">${escapeHtml(commit.message)}</span>
          <button class="action-btn" type="button" data-action="openExternalUrl" data-external-url="${escapeHtml(commit.htmlUrl)}">Open</button>
        </div>
        <div class="commit-meta">${escapeHtml(authorLabel)} · ${dateStr}</div>
      </li>`;
    })
    .join('');

  const prevDisabled = history.page <= 1 ? 'disabled' : '';
  const nextDisabled = !history.hasNextPage ? 'disabled' : '';

  return `
  <ul class="item-list">${items}</ul>
  <div class="pagination-bar">
    <button class="action-btn" type="button" data-action="loadCommitPage" data-page="${history.page - 1}" ${prevDisabled}>Previous</button>
    <span class="muted-note">Page ${history.page}</span>
    <button class="action-btn" type="button" data-action="loadCommitPage" data-page="${history.page + 1}" ${nextDisabled}>Next</button>
  </div>`;
}

function renderFileList(files: readonly WorkingTreeFileChange[]): string {
  if (files.length === 0) {
    return '<p class="muted-note">Working tree is clean. No uncommitted changes detected.</p>';
  }

  const visibleFiles = files.slice(0, MAX_DISPLAY_FILES);
  const items = visibleFiles
    .map((file) => {
      const badge = formatFileBadge(file);
      const scope = file.conflicted
        ? 'Conflict'
        : file.untracked
          ? 'Untracked'
          : file.staged && file.unstaged
            ? 'Staged + Unstaged'
            : file.staged
              ? 'Staged'
              : 'Unstaged';
      const displayPath = file.originalPath ? `${file.originalPath} -> ${file.path}` : file.path;

      return `
      <li class="file-row">
        <div class="file-left" title="${escapeHtml(displayPath)}">
          <span class="status-badge ${badge.cssClass}">${escapeHtml(badge.letter)}</span>
          <span class="file-path mono">${escapeHtml(displayPath)}</span>
        </div>
        <span class="file-scope">${escapeHtml(scope)}</span>
      </li>`;
    })
    .join('');

  const overflowNote =
    files.length > MAX_DISPLAY_FILES
      ? `<p class="muted-note">Showing ${MAX_DISPLAY_FILES} of ${files.length} changed files.</p>`
      : '';

  return `<ul class="item-list">${items}</ul>${overflowNote}`;
}

function formatFileBadge(file: WorkingTreeFileChange): {
  readonly letter: string;
  readonly cssClass: string;
} {
  switch (file.kind) {
    case 'conflicted':
      return { letter: '!', cssClass: 'badge-conflicted' };
    case 'added':
      return { letter: 'A', cssClass: 'badge-added' };
    case 'deleted':
      return { letter: 'D', cssClass: 'badge-deleted' };
    case 'renamed':
    case 'copied':
      return { letter: 'R', cssClass: 'badge-renamed' };
    case 'untracked':
      return { letter: '?', cssClass: 'badge-untracked' };
    default:
      return { letter: 'M', cssClass: 'badge-modified' };
  }
}

function renderIncomingOutgoing(repo: RepositorySnapshot): string {
  const { remote } = repo;
  if (!remote.upstreamName) {
    if (!remote.hasRemote) {
      return '<p class="muted-note">No Git remote configured. Outgoing and incoming commits require a remote upstream.</p>';
    }
    return `<p class="muted-note">No upstream tracking branch configured for <span class="mono">${escapeHtml(repo.branchName)}</span>.</p>`;
  }

  return `
  <div class="subsection-title">Outgoing (Unpushed · ${remote.aheadCount ?? 0})</div>
  ${renderLocalCommitList(remote.outgoingCommits, 'No outgoing commits waiting to be pushed.')}
  <div class="subsection-title">Incoming (Remote · ${remote.behindCount ?? 0})</div>
  ${renderLocalCommitList(remote.incomingCommits, 'No incoming remote commits detected.')}`;
}

function renderLocalCommitList(commits: readonly CommitEntry[], emptyMessage: string): string {
  if (commits.length === 0) {
    return `<p class="muted-note">${escapeHtml(emptyMessage)}</p>`;
  }

  const items = commits
    .map((commit) => {
      const shortDate = escapeHtml(new Date(commit.authoredAtIso).toLocaleDateString());
      return `
      <li class="commit-row">
        <div class="commit-top">
          <span class="commit-hash mono">${escapeHtml(commit.shortHash)}</span>
          <span class="commit-subject" title="${escapeHtml(commit.subject)}">${escapeHtml(commit.subject)}</span>
        </div>
        <div class="commit-meta">${escapeHtml(commit.authorName)} · ${shortDate}</div>
      </li>`;
    })
    .join('');

  return `<ul class="item-list">${items}</ul>`;
}

function renderReminders(
  reminders: readonly PushReminder[],
  remindersEnabled: boolean,
): string {
  const statusHeader = remindersEnabled
    ? '<span class="pill pill-ok">Notifications Active</span>'
    : '<span class="pill pill-warn">Notifications Disabled</span>';

  if (reminders.length === 0) {
    return `
    ${statusHeader}
    <p class="muted-note">No push or branch synchronization warnings right now.</p>`;
  }

  const cards = reminders
    .map((reminder) => {
      const pillClass =
        reminder.severity === 'alert'
          ? 'pill-danger'
          : reminder.severity === 'warning'
            ? 'pill-warn'
            : 'pill-info';

      return `
      <div class="reminder-card">
        <div class="reminder-head">
          <span class="reminder-title">${escapeHtml(reminder.title)}</span>
          <span class="pill ${pillClass}">${escapeHtml(reminder.severity.toUpperCase())}</span>
        </div>
        <p class="reminder-msg">${escapeHtml(reminder.message)}</p>
        <p class="reminder-action">${escapeHtml(reminder.recommendedAction)}</p>
      </div>`;
    })
    .join('');

  return `${statusHeader}${cards}`;
}

function renderNonReadyState(
  state: Exclude<WorkspaceGitState, { readonly kind: 'ready' }>,
): string {
  const titleByKind: Record<typeof state.kind, string> = {
    'no-workspace': 'No Workspace Open',
    'not-a-git-repo': 'Not a Git Repository',
    'git-unavailable': 'Git CLI Unavailable',
    error: 'Repository Inspection Error',
  };

  const badgeClass =
    state.kind === 'git-unavailable' || state.kind === 'error' ? 'pill-danger' : 'pill-warn';

  const pathMarkup =
    'workspaceFolderPath' in state && state.workspaceFolderPath
      ? `<div class="path-box mono">${escapeHtml(state.workspaceFolderPath)}</div>`
      : '';

  return `
  <section class="card">
    <div class="kv-row">
      <h2 class="empty-title">${escapeHtml(titleByKind[state.kind])}</h2>
      <span class="pill ${badgeClass}">Inactive</span>
    </div>
    <p class="muted-note">${escapeHtml(state.message)}</p>
    ${pathMarkup}
  </section>`;
}
