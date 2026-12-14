import * as vscode from 'vscode';
import { DashboardViewModel } from '../types/git';
import { createNonce } from '../utils/html';
import { renderDashboardHtml } from './dashboardRenderer';

interface IncomingWebviewMessage {
  readonly type?: unknown;
  readonly url?: unknown;
  readonly page?: unknown;
}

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
}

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
    private readonly handlers: SidebarHandlers,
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

      switch (message.type) {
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
          if (typeof message.page === 'number' && Number.isInteger(message.page) && message.page >= 1) {
            void this.handlers.onLoadCommitPageRequested(message.page);
          }
          break;
        case 'openExternalUrl':
          if (typeof message.url === 'string') {
            void this.handlers.onOpenExternalUrlRequested(message.url);
          }
          break;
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
    this.view.webview.html = renderDashboardHtml(
      this.view.webview.cspSource,
      nonce,
      this.latestModel,
    );
  }
}
