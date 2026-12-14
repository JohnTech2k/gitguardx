import { DeveloperRecord, ITeamRepository, TeamSessionRecord } from '../repositories/types';
import {
  generateSessionToken,
  sha256Hex,
  verifySessionTokenSignature,
} from '../security/secrets';
import { IGitHubTokenVerifier } from './githubTokenVerifier';

export interface AuthenticatedContext {
  readonly developer: DeveloperRecord;
  readonly session: TeamSessionRecord;
  readonly rawToken: string;
}

export interface ExchangeSessionResult {
  readonly sessionToken: string;
  readonly expiresAtIso: string;
  readonly clientInstanceId: string;
  readonly developer: {
    readonly id: string;
    readonly username: string;
    readonly displayName: string | null;
  };
}

export class AuthError extends Error {
  public constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'AuthError';
  }
}

/**
 * Issues and verifies short-lived HMAC-signed, revokable team session tokens.
 */
export class SessionService {
  public constructor(
    private readonly repository: ITeamRepository,
    private readonly githubVerifier: IGitHubTokenVerifier,
    private readonly signingSecret: string,
    private readonly sessionTtlSeconds: number,
  ) {}

  public async exchangeGitHubToken(
    githubToken: string,
    clientInstanceId: string,
  ): Promise<ExchangeSessionResult> {
    const verifiedUser = await this.githubVerifier.verifyToken(githubToken);
    const developer = await this.repository.upsertGitHubDeveloper({
      githubUserId: verifiedUser.githubUserId,
      username: verifiedUser.username,
      displayName: verifiedUser.displayName,
    });

    const { rawToken, tokenHash } = generateSessionToken(this.signingSecret);
    const expiresAt = new Date(Date.now() + this.sessionTtlSeconds * 1000);

    await this.repository.createSession({
      developerId: developer.id,
      tokenHash,
      clientInstanceId,
      expiresAt,
    });

    return {
      sessionToken: rawToken,
      expiresAtIso: expiresAt.toISOString(),
      clientInstanceId,
      developer: {
        id: developer.id,
        username: developer.username,
        displayName: developer.displayName,
      },
    };
  }

  public async authenticateAuthorizationHeader(
    authorizationHeader: string | undefined,
    now: Date = new Date(),
  ): Promise<AuthenticatedContext> {
    if (!authorizationHeader) {
      throw new AuthError(401, 'Missing Authorization header.');
    }

    const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
    if (!match) {
      throw new AuthError(401, 'Authorization header must use Bearer token format.');
    }

    const rawToken = match[1];
    if (!verifySessionTokenSignature(rawToken, this.signingSecret)) {
      throw new AuthError(401, 'Invalid team session token.');
    }

    const tokenHash = sha256Hex(rawToken);
    const session = await this.repository.findActiveSessionByTokenHash(tokenHash, now);
    if (!session) {
      throw new AuthError(401, 'Team session is expired or has been revoked.');
    }

    const developer = await this.repository.findDeveloperById(session.developerId);
    if (!developer) {
      throw new AuthError(401, 'Developer account for session no longer exists.');
    }

    return {
      developer,
      session,
      rawToken,
    };
  }

  public async revokeSession(rawToken: string): Promise<boolean> {
    if (!verifySessionTokenSignature(rawToken, this.signingSecret)) {
      return false;
    }
    return this.repository.revokeSessionByTokenHash(sha256Hex(rawToken));
  }
}
