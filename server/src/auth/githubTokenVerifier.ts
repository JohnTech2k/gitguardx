import * as https from 'node:https';
import { redactSecrets } from '../security/secrets';

export interface VerifiedGitHubUser {
  readonly githubUserId: number;
  readonly username: string;
  readonly displayName: string | null;
}

export interface IGitHubTokenVerifier {
  verifyToken(githubToken: string): Promise<VerifiedGitHubUser>;
}

export class GitHubVerificationError extends Error {
  public constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(redactSecrets(message));
    this.name = 'GitHubVerificationError';
  }
}

/**
 * Verifies a GitHub access token directly against https://api.github.com/user.
 */
export class NodeGitHubTokenVerifier implements IGitHubTokenVerifier {
  public constructor(private readonly timeoutMs: number = 8000) {}

  public verifyToken(githubToken: string): Promise<VerifiedGitHubUser> {
    const trimmed = githubToken.trim();
    if (!trimmed) {
      return Promise.reject(new GitHubVerificationError(400, 'GitHub token is required.'));
    }

    return new Promise((resolve, reject) => {
      const req = https.request(
        'https://api.github.com/user',
        {
          method: 'GET',
          timeout: this.timeoutMs,
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${trimmed}`,
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'GuitGuardX-Team-Server',
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const status = res.statusCode ?? 0;
            const rawBody = Buffer.concat(chunks).toString('utf8');

            if (status === 401) {
              reject(
                new GitHubVerificationError(
                  401,
                  'GitHub credentials were rejected as invalid or expired.',
                ),
              );
              return;
            }
            if (status === 403 || status === 429) {
              reject(
                new GitHubVerificationError(
                  503,
                  'GitHub verification temporarily unavailable due to rate limiting.',
                ),
              );
              return;
            }
            if (status < 200 || status >= 300) {
              reject(
                new GitHubVerificationError(
                  502,
                  `GitHub user verification failed with status ${status}.`,
                ),
              );
              return;
            }

            try {
              const parsed = JSON.parse(rawBody) as {
                id?: unknown;
                login?: unknown;
                name?: unknown;
              };
              if (typeof parsed.id !== 'number' || typeof parsed.login !== 'string') {
                reject(
                  new GitHubVerificationError(
                    502,
                    'GitHub returned an unexpected user profile payload.',
                  ),
                );
                return;
              }
              resolve({
                githubUserId: parsed.id,
                username: parsed.login,
                displayName: typeof parsed.name === 'string' ? parsed.name : null,
              });
            } catch {
              reject(
                new GitHubVerificationError(502, 'GitHub returned malformed JSON during auth.'),
              );
            }
          });
        },
      );

      req.on('timeout', () => {
        req.destroy(new Error('GitHub verification request timed out.'));
      });

      req.on('error', (error) => {
        reject(
          new GitHubVerificationError(
            502,
            redactSecrets(error.message || 'Network error verifying GitHub token.', [trimmed]),
          ),
        );
      });

      req.end();
    });
  }
}
