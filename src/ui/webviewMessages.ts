export type SimpleWebviewActionType =
  | 'refresh'
  | 'fetch'
  | 'openSettings'
  | 'connectGitHub'
  | 'disconnectGitHub'
  | 'checkGitHub'
  | 'refreshGitHub'
  | 'teamConnectAccount'
  | 'teamCreateWorkspace'
  | 'teamJoinWorkspace'
  | 'teamSwitchWorkspace'
  | 'teamEnableSharing'
  | 'teamPauseSharing'
  | 'teamResumeSharing'
  | 'teamDisableSharing'
  | 'teamLeaveWorkspace'
  | 'teamDisconnectAccount'
  | 'teamOpenSettings';

export type ValidatedWebviewMessage =
  | { readonly type: SimpleWebviewActionType }
  | { readonly type: 'loadCommitPage'; readonly page: number }
  | { readonly type: 'openExternalUrl'; readonly url: string };

const ALLOWED_SIMPLE_ACTIONS = new Set<string>([
  'refresh',
  'fetch',
  'openSettings',
  'connectGitHub',
  'disconnectGitHub',
  'checkGitHub',
  'refreshGitHub',
  'teamConnectAccount',
  'teamCreateWorkspace',
  'teamJoinWorkspace',
  'teamSwitchWorkspace',
  'teamEnableSharing',
  'teamPauseSharing',
  'teamResumeSharing',
  'teamDisableSharing',
  'teamLeaveWorkspace',
  'teamDisconnectAccount',
  'teamOpenSettings',
]);

const MAX_EXTERNAL_URL_LENGTH = 2048;

/**
 * Strictly validates incoming messages from the sidebar Webview.
 * Only known, extension-host-mediated actions are permitted; arbitrary commands,
 * tokens, or backend URLs are rejected.
 */
export function validateIncomingWebviewMessage(raw: unknown): ValidatedWebviewMessage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  const msg = raw as Record<string, unknown>;
  if (typeof msg.type !== 'string') {
    return null;
  }

  if (ALLOWED_SIMPLE_ACTIONS.has(msg.type)) {
    return { type: msg.type as SimpleWebviewActionType };
  }

  if (msg.type === 'loadCommitPage') {
    if (
      typeof msg.page === 'number' &&
      Number.isInteger(msg.page) &&
      msg.page >= 1 &&
      msg.page <= 10_000
    ) {
      return { type: 'loadCommitPage', page: msg.page };
    }
    return null;
  }

  if (msg.type === 'openExternalUrl') {
    if (
      typeof msg.url === 'string' &&
      msg.url.length > 0 &&
      msg.url.length <= MAX_EXTERNAL_URL_LENGTH
    ) {
      try {
        const parsed = new URL(msg.url);
        const host = parsed.hostname.toLowerCase();
        if (parsed.protocol === 'https:' && (host === 'github.com' || host.endsWith('.github.com'))) {
          return { type: 'openExternalUrl', url: msg.url };
        }
      } catch {
        return null;
      }
    }
    return null;
  }

  return null;
}
