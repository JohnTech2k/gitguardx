import {
  TeamActiveBranchView,
  TeamDashboardViewModel,
  TeamFileActivityView,
  TeamMemberSummaryView,
  TeamOverlapAlertView,
  TeamPresenceStatus,
} from '../types/team';
import { escapeHtml } from '../utils/html';

export const TEAM_SECTION_IDS = [
  'gg-team-connection',
  'gg-team-members',
  'gg-team-branches',
  'gg-team-activity',
  'gg-team-overlaps',
  'gg-team-privacy',
] as const;

export type TeamSectionId = (typeof TEAM_SECTION_IDS)[number];

const MAX_TEAM_ACTIVITY_ITEMS = 40;
const MAX_TEAM_MEMBERS = 30;
const MAX_TEAM_BRANCHES = 30;

function formatPresencePill(status: TeamPresenceStatus): string {
  switch (status) {
    case 'online':
      return '<span class="pill pill-ok">Online</span>';
    case 'idle':
      return '<span class="pill pill-warn">Idle</span>';
    case 'offline':
      return '<span class="pill pill-muted">Offline</span>';
  }
}

function formatConnectionBadge(team: TeamDashboardViewModel): string {
  if (!team.enabled) {
    return '<span class="pill pill-muted">Disabled</span>';
  }
  switch (team.connectionStatus) {
    case 'connected-ws':
      return '<span class="pill pill-ok">Connected · WebSocket</span>';
    case 'connected-polling':
      return '<span class="pill pill-info">Connected · REST Polling</span>';
    case 'connecting':
      return '<span class="pill pill-info">Connecting...</span>';
    case 'reconnecting':
      return '<span class="pill pill-warn">Reconnecting...</span>';
    case 'paused':
      return '<span class="pill pill-warn">Paused</span>';
    case 'error':
      return '<span class="pill pill-danger">Error</span>';
    case 'disconnected':
      return '<span class="pill pill-warn">Disconnected</span>';
  }
}

function formatTimestampShort(iso: string | null): string {
  if (!iso) {
    return '—';
  }
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? escapeHtml(iso) : escapeHtml(date.toLocaleTimeString());
}

function formatFileKeyLabel(displayKey: string, isHashed: boolean): {
  readonly text: string;
  readonly title: string;
  readonly badge: string;
} {
  if (isHashed) {
    const abbreviated =
      displayKey.length > 22 ? `${displayKey.slice(0, 18)}…` : displayKey;
    return {
      text: abbreviated,
      title: `Blind-index HMAC-SHA256 identifier (not reversible to filenames): ${displayKey}`,
      badge: '<span class="pill pill-merged">HMAC ID</span>',
    };
  }
  return {
    text: displayKey,
    title: displayKey,
    badge: '<span class="pill pill-info">Path</span>',
  };
}

function renderChangeBadge(changeKind: TeamFileActivityView['changeKind']): string {
  switch (changeKind) {
    case 'added':
      return '<span class="status-badge badge-added">A</span>';
    case 'deleted':
      return '<span class="status-badge badge-deleted">D</span>';
    case 'renamed':
      return '<span class="status-badge badge-renamed">R</span>';
    case 'untracked':
      return '<span class="status-badge badge-untracked">?</span>';
    case 'conflicted':
      return '<span class="status-badge badge-conflicted">!</span>';
    default:
      return '<span class="status-badge badge-modified">M</span>';
  }
}

function renderConnectionCardInner(team: TeamDashboardViewModel): string {
  const badge = formatConnectionBadge(team);
  const transportLabel =
    team.transportMode === 'websocket'
      ? 'WebSocket'
      : team.transportMode === 'polling'
        ? 'REST Polling Fallback'
        : 'None';

  let bodyHtml = '';
  if (!team.enabled) {
    bodyHtml = `
      <p class="muted-note">Team Mode is disabled (Personal Git monitoring remains fully active).</p>
      <div class="inline-actions" style="margin-top:8px;">
        <button class="action-btn" type="button" data-action="teamOpenSettings">Team Settings</button>
      </div>`;
  } else if (team.authStatus === 'disconnected') {
    bodyHtml = `
      ${team.authMessage ? `<p class="muted-note">${escapeHtml(team.authMessage)}</p>` : '<p class="muted-note">Not signed in to a GuitGuardX Team Collaboration server.</p>'}
      <div class="inline-actions" style="margin-top:8px;">
        <button class="action-btn action-btn-primary" type="button" data-action="teamConnectAccount">Connect Team Account</button>
        <button class="action-btn" type="button" data-action="teamOpenSettings">Settings</button>
      </div>`;
  } else if (team.authStatus === 'expired') {
    bodyHtml = `
      <p class="error-note">${escapeHtml(team.authMessage ?? 'Team session expired.')}</p>
      <div class="inline-actions" style="margin-top:8px;">
        <button class="action-btn action-btn-primary" type="button" data-action="teamConnectAccount">Reconnect Team Account</button>
      </div>`;
  } else {
    const wsName = team.selectedWorkspace
      ? `${escapeHtml(team.selectedWorkspace.name)}${team.selectedWorkspace.role ? ` (${escapeHtml(team.selectedWorkspace.role)})` : ''}`
      : 'None selected';

    const workspaceActions = team.selectedWorkspace
      ? `
        <button class="action-btn" type="button" data-action="teamSwitchWorkspace">Switch Workspace</button>
        <button class="action-btn" type="button" data-action="teamDisconnectAccount">Disconnect</button>`
      : `
        <button class="action-btn action-btn-primary" type="button" data-action="teamSwitchWorkspace">${team.availableWorkspaceCount > 0 ? 'Select Workspace' : 'Browse Workspaces'}</button>
        <button class="action-btn" type="button" data-action="teamCreateWorkspace">Create Workspace</button>
        <button class="action-btn" type="button" data-action="teamJoinWorkspace">Join via Invite</button>
        <button class="action-btn" type="button" data-action="teamDisconnectAccount">Disconnect</button>`;

    bodyHtml = `
      <div class="kv-row">
        <span class="kv-label">Account</span>
        <span class="kv-value mono">${escapeHtml(team.developerLabel ?? 'Connected')}</span>
      </div>
      <div class="kv-row">
        <span class="kv-label">Workspace</span>
        <span class="kv-value">${wsName}</span>
      </div>
      <div class="kv-row">
        <span class="kv-label">Transport</span>
        <span class="kv-value">${escapeHtml(transportLabel)}</span>
      </div>
      <div class="kv-row">
        <span class="kv-label">Last Sync</span>
        <span class="kv-value mono">${formatTimestampShort(team.lastSyncAtIso)}</span>
      </div>
      ${team.connectionError ? `<p class="error-note">${escapeHtml(team.connectionError)}</p>` : ''}
      <div class="inline-actions" style="margin-top:8px;">
        ${workspaceActions}
      </div>`;
  }

  return `
    <div class="section-header">
      <h2 class="section-label">A. Team Connection</h2>
      ${badge}
    </div>
    ${bodyHtml}`;
}

function renderMemberRow(member: TeamMemberSummaryView): string {
  const branchesLabel = member.activeBranches.map((b) => escapeHtml(b)).join(', ');
  const instanceBadge =
    member.instanceCount > 1
      ? `<span class="pill pill-info">${member.instanceCount} IDE instances</span>`
      : '';

  const instanceDetails =
    member.instanceCount > 1
      ? `<div class="instance-list">${member.instances
          .map(
            (inst) =>
              `<span class="instance-chip mono">${escapeHtml(inst.shortInstanceLabel)}: ${escapeHtml(inst.branchName)} (${escapeHtml(inst.status)})</span>`,
          )
          .join('')}</div>`
      : '';

  return `
    <li class="team-row">
      <div class="team-row-top">
        <span class="team-identity">${escapeHtml(member.identityLabel)}</span>
        <span class="inline-actions">${instanceBadge}${formatPresencePill(member.status)}</span>
      </div>
      <div class="team-row-meta">
        <span>Branch: <span class="mono">${branchesLabel}</span></span>
        <span>${formatTimestampShort(member.lastActivityAtIso)}</span>
      </div>
      ${instanceDetails}
    </li>`;
}

function renderMembersCardInner(team: TeamDashboardViewModel): string {
  let content = '';
  if (!team.enabled || team.authStatus !== 'connected' || !team.selectedWorkspace) {
    content = '<p class="muted-note">Connect and select a team workspace to view active team members.</p>';
  } else if (team.members.length === 0) {
    content = '<p class="muted-note">No active team member presence reported in this workspace yet.</p>';
  } else {
    const visible = team.members.slice(0, MAX_TEAM_MEMBERS);
    content = `<ul class="item-list">${visible.map(renderMemberRow).join('')}</ul>`;
    if (team.members.length > MAX_TEAM_MEMBERS) {
      content += `<p class="muted-note">Showing ${MAX_TEAM_MEMBERS} of ${team.members.length} developers.</p>`;
    }
  }

  return `
    <div class="section-header">
      <h2 class="section-label">B. Team Members</h2>
      <span class="pill pill-info">${team.members.length}</span>
    </div>
    ${content}`;
}

function renderBranchRow(entry: TeamActiveBranchView): string {
  const sha = entry.headCommitShort ? escapeHtml(entry.headCommitShort) : '—';
  const base = entry.baseBranch ? escapeHtml(entry.baseBranch) : '—';
  const instanceSuffix = ` (${escapeHtml(entry.shortInstanceLabel)})`;

  return `
    <li class="team-row">
      <div class="team-row-top">
        <span class="file-path mono" title="${escapeHtml(entry.branchName)}">${escapeHtml(entry.branchName)}</span>
        <span class="inline-actions">
          <span class="pill pill-info mono">↑${entry.aheadCount} ↓${entry.behindCount}</span>
          ${formatPresencePill(entry.status)}
        </span>
      </div>
      <div class="team-row-meta">
        <span>${escapeHtml(entry.developerLabel)}<span class="muted-inline">${instanceSuffix}</span></span>
        <span class="mono">base: ${base} · ${sha}</span>
      </div>
    </li>`;
}

function renderBranchesCardInner(team: TeamDashboardViewModel): string {
  let content = '';
  if (!team.enabled || team.authStatus !== 'connected' || !team.selectedWorkspace) {
    content = '<p class="muted-note">Select a team workspace to inspect teammates&rsquo; active branches.</p>';
  } else if (team.activeBranches.length === 0) {
    content = '<p class="muted-note">No active teammate branches recorded yet.</p>';
  } else {
    const visible = team.activeBranches.slice(0, MAX_TEAM_BRANCHES);
    content = `<ul class="item-list">${visible.map(renderBranchRow).join('')}</ul>`;
  }

  return `
    <div class="section-header">
      <h2 class="section-label">C. Active Branches</h2>
      <span class="pill pill-info">${team.activeBranches.length}</span>
    </div>
    ${content}`;
}

function renderFileActivityRow(item: TeamFileActivityView): string {
  const keyInfo = formatFileKeyLabel(item.displayKey, item.isHashed);
  const scopeLabel = item.scope === 'working_tree' ? 'working_tree' : 'unpushed_commit';

  return `
    <li class="team-row">
      <div class="team-row-top">
        <div class="file-left" title="${escapeHtml(keyInfo.title)}">
          ${renderChangeBadge(item.changeKind)}
          <span class="file-path mono">${escapeHtml(keyInfo.text)}</span>
        </div>
        ${keyInfo.badge}
      </div>
      <div class="team-row-meta">
        <span>${escapeHtml(item.developerLabel)} · <span class="mono">${escapeHtml(item.branchName)}</span></span>
        <span class="mono">${escapeHtml(item.changeKind)} · ${escapeHtml(scopeLabel)}</span>
      </div>
    </li>`;
}

function renderActivityCardInner(team: TeamDashboardViewModel): string {
  const hmacNotice = team.selectedWorkspace?.hashFilePaths
    ? '<p class="muted-note">Blind-index mode active: hashed values are one-way HMAC identifiers, not filenames.</p>'
    : '';

  let content = '';
  if (!team.enabled || team.authStatus !== 'connected' || !team.selectedWorkspace) {
    content = '<p class="muted-note">No shared team file activity while disconnected.</p>';
  } else if (team.fileActivities.length === 0) {
    content = '<p class="muted-note">No shared file activity currently reported in this workspace.</p>';
  } else {
    const visible = team.fileActivities.slice(0, MAX_TEAM_ACTIVITY_ITEMS);
    content = `<ul class="item-list">${visible.map(renderFileActivityRow).join('')}</ul>`;
    if (team.fileActivities.length > MAX_TEAM_ACTIVITY_ITEMS) {
      content += `<p class="muted-note">Showing ${MAX_TEAM_ACTIVITY_ITEMS} of ${team.fileActivities.length} activity entries.</p>`;
    }
  }

  return `
    <div class="section-header">
      <h2 class="section-label">D. File Activity</h2>
      <span class="pill pill-info">${team.fileActivities.length}</span>
    </div>
    ${hmacNotice}
    ${content}`;
}

function renderOverlapAlertCard(alert: TeamOverlapAlertView): string {
  const keyInfo = formatFileKeyLabel(alert.displayKey, alert.isHashed);
  const sevClass = alert.severity === 'HIGH' ? 'pill-danger' : 'pill-warn';
  const devsLabel = alert.developers.map((d) => escapeHtml(d)).join(', ');
  const branchesLabel = alert.branches.map((b) => escapeHtml(b)).join(', ');

  return `
    <div class="reminder-card overlap-card">
      <div class="reminder-head">
        <div class="file-left" title="${escapeHtml(keyInfo.title)}">
          <span class="pill ${sevClass}">${escapeHtml(alert.severity)} RISK</span>
          <span class="file-path mono">${escapeHtml(keyInfo.text)}</span>
        </div>
        ${keyInfo.badge}
      </div>
      <p class="reminder-msg">${escapeHtml(alert.reason)}</p>
      <p class="reminder-action">Developers: ${devsLabel} · Branches: <span class="mono">${branchesLabel}</span></p>
      <p class="muted-note">${escapeHtml(alert.advisoryNotice)}</p>
    </div>`;
}

function renderOverlapsCardInner(team: TeamDashboardViewModel): string {
  const count = team.overlaps.length;
  const pillClass = count > 0 ? 'pill-warn' : 'pill-ok';

  let content = '';
  if (!team.enabled || team.authStatus !== 'connected' || !team.selectedWorkspace) {
    content = '<p class="muted-note">Overlap alerts appear when connected to an active team workspace.</p>';
  } else if (count === 0) {
    content =
      '<p class="muted-note">No overlapping file edits detected right now. Overlapping activity is a coordination warning, not proof of a merge conflict.</p>';
  } else {
    content = team.overlaps.map(renderOverlapAlertCard).join('');
  }

  return `
    <div class="section-header">
      <h2 class="section-label">E. Overlap Alerts</h2>
      <span class="pill ${pillClass}">${count}</span>
    </div>
    ${content}`;
}

function renderPrivacyCardInner(team: TeamDashboardViewModel): string {
  const { sharing } = team;
  let statusPill = '<span class="pill pill-muted">Off</span>';
  if (sharing.operationalStatus === 'active') {
    statusPill = '<span class="pill pill-ok">Active</span>';
  } else if (sharing.operationalStatus === 'paused') {
    statusPill = '<span class="pill pill-warn">Paused</span>';
  } else if (sharing.operationalStatus === 'hmac-unavailable') {
    statusPill = '<span class="pill pill-danger">HMAC Unavailable</span>';
  }

  const modeLabel =
    sharing.privacyMode === 'hmac-blind-index'
      ? 'HMAC Blind-Index Identifiers'
      : 'Approved Repo-Relative Paths';

  const hmacLabel =
    sharing.privacyMode === 'hmac-blind-index'
      ? sharing.hmacKeyAvailable
        ? 'Available (SecretStorage)'
        : 'Unavailable (no key provisioned — publishing disabled)'
      : 'Not active (Standard relative-path mode)';

  const hmacWarning =
    sharing.privacyMode === 'hmac-blind-index' && !sharing.hmacKeyAvailable
      ? '<p class="warn-note">Strict privacy HMAC key is unavailable (automatic E2E key distribution is not yet implemented). File-path publishing remains disabled; GitGuard never falls back to plaintext paths.</p>'
      : '';

  const canManageWorkspace = Boolean(
    team.enabled && team.authStatus === 'connected' && team.selectedWorkspace,
  );

  const controlsHtml = canManageWorkspace
    ? `
      <div class="inline-actions" style="margin-top:8px;">
        ${
          !sharing.consentEnabled
            ? '<button class="action-btn action-btn-primary" type="button" data-action="teamEnableSharing">Enable Sharing</button>'
            : '<button class="action-btn" type="button" data-action="teamDisableSharing">Disable Sharing</button>'
        }
        ${
          sharing.paused
            ? '<button class="action-btn action-btn-primary" type="button" data-action="teamResumeSharing">Resume Sharing</button>'
            : '<button class="action-btn" type="button" data-action="teamPauseSharing">Pause Sharing</button>'
        }
        <button class="action-btn" type="button" data-action="teamSwitchWorkspace">Switch Workspace</button>
        <button class="action-btn" type="button" data-action="teamLeaveWorkspace">Leave Workspace</button>
      </div>`
    : '<p class="muted-note">Connect and select a team workspace to configure sharing and privacy controls.</p>';

  return `
    <div class="section-header">
      <h2 class="section-label">F. Sharing &amp; Privacy</h2>
      ${statusPill}
    </div>
    <div class="kv-row">
      <span class="kv-label">Consent</span>
      <span class="kv-value">${sharing.consentEnabled ? 'Enabled (explicit opt-in)' : 'Disabled (default OFF)'}</span>
    </div>
    <div class="kv-row">
      <span class="kv-label">Sharing State</span>
      <span class="kv-value">${sharing.paused ? 'Paused' : sharing.consentEnabled ? 'Publishing Active' : 'Inactive'}</span>
    </div>
    <div class="kv-row">
      <span class="kv-label">Privacy Mode</span>
      <span class="kv-value">${escapeHtml(modeLabel)}</span>
    </div>
    <div class="kv-row">
      <span class="kv-label">HMAC Key</span>
      <span class="kv-value">${escapeHtml(hmacLabel)}</span>
    </div>
    ${hmacWarning}
    ${sharing.lastError ? `<p class="error-note">${escapeHtml(sharing.lastError)}</p>` : ''}
    <div class="disclosure-box">
      <div class="subsection-title">Shared when enabled</div>
      <ul class="disclosure-list">
        ${sharing.sharedFieldsSummary.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}
      </ul>
      <div class="subsection-title">Never shared</div>
      <ul class="disclosure-list">
        ${sharing.neverSharedSummary.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}
      </ul>
    </div>
    ${controlsHtml}`;
}

/**
 * Renders individual HTML contents for each of the 6 Team Collaboration sections.
 * Used both for full initial HTML assembly and differential WebSocket/polling patches.
 */
export function buildTeamSectionHtmlMap(
  team: TeamDashboardViewModel,
): Readonly<Record<TeamSectionId, string>> {
  return {
    'gg-team-connection': renderConnectionCardInner(team),
    'gg-team-members': renderMembersCardInner(team),
    'gg-team-branches': renderBranchesCardInner(team),
    'gg-team-activity': renderActivityCardInner(team),
    'gg-team-overlaps': renderOverlapsCardInner(team),
    'gg-team-privacy': renderPrivacyCardInner(team),
  };
}

/**
 * Renders the complete Team Collaboration divider and cards (Sections A–F).
 */
export function renderTeamCollaborationSections(team: TeamDashboardViewModel): string {
  const sections = buildTeamSectionHtmlMap(team);

  return `
  <div class="group-divider">
    <span>Team Collaboration</span>
    <span class="pill ${team.enabled ? 'pill-info' : 'pill-muted'}">${team.enabled ? 'Team Mode' : 'Team Off'}</span>
  </div>
  <section id="gg-team-connection" class="card" aria-label="Team connection">${sections['gg-team-connection']}</section>
  <section id="gg-team-members" class="card" aria-label="Team members">${sections['gg-team-members']}</section>
  <section id="gg-team-branches" class="card" aria-label="Active team branches">${sections['gg-team-branches']}</section>
  <section id="gg-team-activity" class="card" aria-label="Shared team file activity">${sections['gg-team-activity']}</section>
  <section id="gg-team-overlaps" class="card" aria-label="Overlap alerts">${sections['gg-team-overlaps']}</section>
  <section id="gg-team-privacy" class="card" aria-label="Team sharing and privacy controls">${sections['gg-team-privacy']}</section>`;
}
