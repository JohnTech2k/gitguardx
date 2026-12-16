import * as vscode from 'vscode';
import { DashboardViewModel } from '../types/git';
import { TeamDashboardViewModel } from '../types/team';
import { createNonce } from '../utils/html';
import { renderDashboardHtml } from './dashboardRenderer';
import { TEAM_SECTION_IDS, TeamSectionId, buildTeamSectionHtmlMap } from './teamDashboardRenderer';
import { validateIncomingWebviewMessage } from './webviewMessages';

export interface SidebarHandlers {
  readonly onRefreshRequested: () => Promise<void>;
  readonly onFetchRequested: () => Promise<void>;
  readonly onOpenSettingsRequested: () => Promise<void>;
  readonly onConnectGitHubRequested: () => Promise<void>;
  readonly onDisconnectGitHubRequested: () => Promise<void>;
  readonly onCheckGitHubRequested: () => Promise<void>;
  readonly onRefreshGitHubRequested: () => Promise<void>;
  readonly onLoadCommitPageRequested: (page: number) => Promise<void>;
  readonly onOpenExternalUrlRequested: (url: string) => Promise<void>;
  readonly onTeamActionRequested?: (action: string) => Promise<void>;
}

function buildNonTeamSignature(model: DashboardViewModel): string {
  return JSON.stringify({
    state: model.state,
    reminders: model.reminders,
    remindersEnabled: model.remindersEnabled,
    github: model.github,
  });
}

/**
 * Renders the GitGuard sidebar dashboard using VS Code's WebviewViewProvider API.
 * Uses differential section patching for real-time Team updates to avoid full HTML reloads.
 */
export class GitGuardSidebarProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  public static readonly viewType = 'gitguard.dashboard';

  private view: vscode.WebviewView | undefined;
  private viewDisposables: vscode.Disposable[] = [];
  private latestModel: DashboardViewModel = {
    state: {
      kind: 'no-workspace',
      message: 'Inspecting workspace...',
    },
    reminders: [],
    remindersEnabled: true,
  };
  private lastNonTeamSignature: string | null = null;
  private lastTeamSections: Readonly<Record<TeamSectionId, string>> | null = null;
  private lastTeamEnabled: boolean | null = null;

  public constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly handlers: SidebarHandlers,
  ) {}

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.disposeViewListeners();
    this.view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };

    const messageSub = webviewView.webview.onDidReceiveMessage((rawMessage: unknown) => {
      const validated = validateIncomingWebviewMessage(rawMessage);
      if (!validated) {
        return;
      }

      switch (validated.type) {
        case 'refresh':
          void this.handlers.onRefreshRequested();
          break;
        case 'fetch':
          void this.handlers.onFetchRequested();
          break;
        case 'openSettings':
          void this.handlers.onOpenSettingsRequested();
          break;
        case 'connectGitHub':
          void this.handlers.onConnectGitHubRequested();
          break;
        case 'disconnectGitHub':
          void this.handlers.onDisconnectGitHubRequested();
          break;
        case 'checkGitHub':
          void this.handlers.onCheckGitHubRequested();
          break;
        case 'refreshGitHub':
          void this.handlers.onRefreshGitHubRequested();
          break;
        case 'loadCommitPage':
          void this.handlers.onLoadCommitPageRequested(validated.page);
          break;
        case 'openExternalUrl':
          void this.handlers.onOpenExternalUrlRequested(validated.url);
          break;
        case 'teamConnectAccount':
        case 'teamCreateWorkspace':
        case 'teamJoinWorkspace':
        case 'teamSwitchWorkspace':
        case 'teamEnableSharing':
        case 'teamPauseSharing':
        case 'teamResumeSharing':
        case 'teamDisableSharing':
        case 'teamLeaveWorkspace':
        case 'teamDisconnectAccount':
        case 'teamOpenSettings':
          void this.handlers.onTeamActionRequested?.(validated.type);
          break;
      }
    });

    const disposeSub = webviewView.onDidDispose(() => {
      if (this.view === webviewView) {
        this.view = undefined;
        this.lastNonTeamSignature = null;
        this.lastTeamSections = null;
        this.lastTeamEnabled = null;
        this.disposeViewListeners();
      }
    });

    this.viewDisposables.push(messageSub, disposeSub);
    this.renderFullHtml();
  }

  public updateModel(model: DashboardViewModel): void {
    const nextNonTeamSig = buildNonTeamSignature(model);
    const canPatchOnlyTeam =
      Boolean(this.view) &&
      this.lastNonTeamSignature === nextNonTeamSig &&
      this.lastTeamSections !== null &&
      model.teamDashboard !== undefined;

    this.latestModel = model;

    if (!this.view) {
      return;
    }

    if (canPatchOnlyTeam && model.teamDashboard) {
      this.applyIncrementalTeamPatch(model.teamDashboard);
      return;
    }

    this.renderFullHtml();
  }

  /**
   * Incrementally updates only changed Team Collaboration sections in the rendered Webview.
   */
  public updateTeamDashboard(teamDashboard: TeamDashboardViewModel | undefined): void {
    this.latestModel = {
      ...this.latestModel,
      teamDashboard,
    };

    if (!this.view) {
      return;
    }

    if (!teamDashboard) {
      if (this.lastTeamSections !== null) {
        this.renderFullHtml();
      }
      return;
    }

    if (this.lastTeamSections === null) {
      this.renderFullHtml();
      return;
    }

    this.applyIncrementalTeamPatch(teamDashboard);
  }

  public dispose(): void {
    this.view = undefined;
    this.lastNonTeamSignature = null;
    this.lastTeamSections = null;
    this.lastTeamEnabled = null;
    this.disposeViewListeners();
  }

  private applyIncrementalTeamPatch(teamDashboard: TeamDashboardViewModel): void {
    if (!this.view) {
      return;
    }

    const nextSections = buildTeamSectionHtmlMap(teamDashboard);
    const patches: Partial<Record<TeamSectionId, string>> = {};
    let hasChanges = false;

    for (const id of TEAM_SECTION_IDS) {
      if (!this.lastTeamSections || this.lastTeamSections[id] !== nextSections[id]) {
        patches[id] = nextSections[id];
        hasChanges = true;
      }
    }

    const enabledChanged = this.lastTeamEnabled !== teamDashboard.enabled;
    if (!hasChanges && !enabledChanged) {
      return;
    }

    this.lastTeamSections = nextSections;
    this.lastTeamEnabled = teamDashboard.enabled;

    void this.view.webview.postMessage({
      type: 'teamSectionPatch',
      patches,
      teamEnabled: teamDashboard.enabled,
    });
  }

  private renderFullHtml(): void {
    if (!this.view) {
      return;
    }

    const nonce = createNonce();
    this.view.webview.html = renderDashboardHtml(
      this.view.webview.cspSource,
      nonce,
      this.latestModel,
    );

    this.lastNonTeamSignature = buildNonTeamSignature(this.latestModel);
    if (this.latestModel.teamDashboard) {
      this.lastTeamSections = buildTeamSectionHtmlMap(this.latestModel.teamDashboard);
      this.lastTeamEnabled = this.latestModel.teamDashboard.enabled;
    } else {
      this.lastTeamSections = null;
      this.lastTeamEnabled = null;
    }
  }

  private disposeViewListeners(): void {
    for (const sub of this.viewDisposables) {
      sub.dispose();
    }
    this.viewDisposables = [];
  }
}
