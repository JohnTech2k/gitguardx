import * as vscode from 'vscode';
import {
  CommitEntry,
  DashboardViewModel,
  PushReminder,
  RepositorySnapshot,
  WorkingTreeFileChange,
  WorkspaceGitState,
} from '../types/git';
import { createNonce, escapeHtml } from '../utils/html';

interface IncomingWebviewMessage {
  readonly type?: unknown;
}

const MAX_DISPLAY_FILES = 50;

/**
 * Renders the GitGuard sidebar dashboard using VS Code's WebviewViewProvider API.
 */
export class GitGuardSidebarProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'gitguard.dashboard';

  private view: vscode.WebviewView | undefined;
  private latestModel: DashboardViewModel = {
    state: {
      kind: 'no-workspace',
      message: 'Inspecting workspace...',
    },
    reminders: [],
    remindersEnabled: true,
  };

  public constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly onRefreshRequested: () => Promise<void>,
    private readonly onFetchRequested: () => Promise<void>,
    private readonly onOpenSettingsRequested: () => Promise<void>,
  ) {}

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };

    webviewView.webview.onDidReceiveMessage((message: IncomingWebviewMessage) => {
      if (!message || typeof message !== 'object') {
        return;
      }

      if (message.type === 'refresh') {
        void this.onRefreshRequested();
      } else if (message.type === 'fetch') {
        void this.onFetchRequested();
      } else if (message.type === 'openSettings') {
        void this.onOpenSettingsRequested();
      }
    });

    webviewView.onDidDispose(() => {
      if (this.view === webviewView) {
        this.view = undefined;
      }
    });

    this.render();
  }

  public updateModel(model: DashboardViewModel): void {
    this.latestModel = model;
    this.render();
  }

  private render(): void {
    if (!this.view) {
      return;
    }

    const nonce = createNonce();
    this.view.webview.html = this.buildHtml(this.view.webview, nonce, this.latestModel);
  }

  private buildHtml(
    webview: vscode.Webview,
    nonce: string,
    model: DashboardViewModel,
  ): string {
    const bodyContent =
      model.state.kind === 'ready'
        ? this.renderRepositoryDashboard(
            model.state.repository,
            model.reminders,
            model.remindersEnabled,
          )
        : this.renderNonReadyState(model.state);

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
  <title>GitGuard Dashboard</title>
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
    }

    * {
      box-sizing: border-box;
    }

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

    .header-actions {
      display: flex;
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
      gap: 5px;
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

    .metric-count {
      font-size: 13px;
      font-weight: 700;
      line-height: 1.1;
    }

    .metric-name {
      font-size: 9px;
      color: var(--gg-muted);
      margin-top: 2px;
    }

    .item-list {
      margin: 6px 0 0;
      padding: 0;
      list-style: none;
      display: flex;
      flex-direction: column;
      gap: 5px;
    }

    .file-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 4px 6px;
      border-radius: 5px;
      background: color-mix(in srgb, var(--gg-bg) 65%, transparent);
      border: 1px solid color-mix(in srgb, var(--gg-border) 45%, transparent);
    }

    .file-left {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }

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

    .file-path {
      font-size: 11px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .file-scope {
      font-size: 9px;
      color: var(--gg-muted);
      flex-shrink: 0;
    }

    .commit-row {
      padding: 5px 7px;
      border-radius: 5px;
      background: color-mix(in srgb, var(--gg-bg) 65%, transparent);
      border: 1px solid color-mix(in srgb, var(--gg-border) 45%, transparent);
    }

    .commit-top {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 6px;
    }

    .commit-hash {
      color: var(--gg-accent);
      font-size: 10px;
      font-weight: 700;
      flex-shrink: 0;
    }

    .commit-subject {
      font-size: 11px;
      font-weight: 500;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
    }

    .commit-meta {
      margin-top: 2px;
      font-size: 10px;
      color: var(--gg-muted);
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

    .reminder-title {
      font-weight: 700;
      font-size: 11px;
    }

    .reminder-msg {
      margin: 0 0 3px;
      font-size: 11px;
    }

    .reminder-action {
      margin: 0;
      font-size: 10px;
      color: var(--gg-muted);
    }

    .muted-note {
      margin: 4px 0 0;
      color: var(--gg-muted);
      font-size: 11px;
    }

    .warn-note {
      margin: 6px 0 0;
      padding: 5px 7px;
      border-radius: 5px;
      font-size: 10px;
      color: var(--gg-warn);
      background: color-mix(in srgb, var(--gg-warn) 12%, transparent);
      border: 1px solid color-mix(in srgb, var(--gg-warn) 35%, transparent);
      word-break: break-word;
    }

    .path-box {
      margin-top: 8px;
      padding-top: 7px;
      border-top: 1px solid color-mix(in srgb, var(--gg-border) 55%, transparent);
      color: var(--gg-muted);
      font-size: 10px;
      word-break: break-all;
    }

    .empty-title {
      font-size: 13px;
      font-weight: 700;
      margin: 0 0 6px;
    }

    .footer-meta {
      margin-top: 6px;
      text-align: right;
      font-size: 10px;
      color: var(--gg-muted);
    }
  </style>
</head>
<body>
  <header class="header">
    <div>
      <div class="brand-title">
        <span class="brand-dot"></span>
        <span>GitGuard</span>
      </div>
      <p class="tagline">Detect early. Collaborate intelligently. Push confidently.</p>
    </div>
    <div class="header-actions">
      <button id="fetchBtn" class="action-btn" type="button" title="Safely fetch remote updates (no merge/pull)">Fetch</button>
      <button id="refreshBtn" class="action-btn" type="button" title="Refresh Git status">Refresh</button>
    </div>
  </header>

  ${bodyContent}

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const refreshBtn = document.getElementById('refreshBtn');
    const fetchBtn = document.getElementById('fetchBtn');
    const settingsBtn = document.getElementById('settingsBtn');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'refresh' });
      });
    }
    if (fetchBtn) {
      fetchBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'fetch' });
      });
    }
    if (settingsBtn) {
      settingsBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'openSettings' });
      });
    }
  </script>
</body>
</html>`;
  }

  private renderRepositoryDashboard(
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
  <!-- 1. Repository Overview -->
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

  <!-- 2. Current Branch and Upstream -->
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

  <!-- 3. Working-Tree Changes -->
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
    ${this.renderFileList(workingTree.files)}
  </section>

  <!-- 4. Incoming and Outgoing Commits -->
  <section class="card" aria-label="Incoming and outgoing commits">
    <div class="section-header">
      <h2 class="section-label">4. Incoming &amp; Outgoing Commits</h2>
      <span class="pill pill-info">↑${ahead} / ↓${behind}</span>
    </div>
    ${this.renderIncomingOutgoing(repo)}
  </section>

  <!-- 5. Recent Commit Activity -->
  <section class="card" aria-label="Recent commit activity">
    <div class="section-header">
      <h2 class="section-label">5. Recent Commit Activity</h2>
      <span class="pill pill-info">${repo.recentCommits.length}</span>
    </div>
    ${this.renderCommitList(repo.recentCommits, 'No local commits recorded yet.')}
  </section>

  <!-- 6. Push Reminders -->
  <section class="card" aria-label="Push reminders">
    <div class="section-header">
      <h2 class="section-label">6. Push Reminders</h2>
      <button id="settingsBtn" class="action-btn" type="button" title="Configure GitGuard reminders">Configure</button>
    </div>
    ${this.renderReminders(reminders, remindersEnabled)}
  </section>

  <div class="footer-meta">Last checked: ${checkedTime}</div>`;
  }

  private renderFileList(files: readonly WorkingTreeFileChange[]): string {
    if (files.length === 0) {
      return '<p class="muted-note">Working tree is clean. No uncommitted changes detected.</p>';
    }

    const visibleFiles = files.slice(0, MAX_DISPLAY_FILES);
    const items = visibleFiles
      .map((file) => {
        const badge = this.formatFileBadge(file);
        const scope = file.conflicted
          ? 'Conflict'
          : file.untracked
            ? 'Untracked'
            : file.staged && file.unstaged
              ? 'Staged + Unstaged'
              : file.staged
                ? 'Staged'
                : 'Unstaged';
        const displayPath = file.originalPath
          ? `${file.originalPath} -> ${file.path}`
          : file.path;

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

  private formatFileBadge(file: WorkingTreeFileChange): {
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

  private renderIncomingOutgoing(repo: RepositorySnapshot): string {
    const { remote } = repo;
    if (!remote.upstreamName) {
      if (!remote.hasRemote) {
        return '<p class="muted-note">No Git remote configured. Outgoing and incoming commits require a remote upstream.</p>';
      }
      return `<p class="muted-note">No upstream tracking branch configured for <span class="mono">${escapeHtml(repo.branchName)}</span>.</p>`;
    }

    return `
    <div class="subsection-title">Outgoing (Unpushed · ${remote.aheadCount ?? 0})</div>
    ${this.renderCommitList(remote.outgoingCommits, 'No outgoing commits waiting to be pushed.')}
    <div class="subsection-title">Incoming (Remote · ${remote.behindCount ?? 0})</div>
    ${this.renderCommitList(remote.incomingCommits, 'No incoming remote commits detected.')}`;
  }

  private renderCommitList(commits: readonly CommitEntry[], emptyMessage: string): string {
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

  private renderReminders(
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

  private renderNonReadyState(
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
}
