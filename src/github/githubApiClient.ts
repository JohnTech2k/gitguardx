import * as https from 'node:https';

export interface HttpRequestOptions {
  readonly url: string;
  readonly method: 'GET' | 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs?: number;
}

export interface HttpResponse {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: string;
}

export interface IHttpTransport {
  request(options: HttpRequestOptions): Promise<HttpResponse>;
}

export interface GitHubRateLimitInfo {
  readonly remaining: number | null;
  readonly resetIso: string | null;
}

export interface GitHubApiResponse<T> {
  readonly data: T;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly rateLimit: GitHubRateLimitInfo;
}

export type GitHubApiErrorKind =
  | 'unauthorized'
  | 'forbidden'
  | 'rate-limited'
  | 'not-found'
  | 'network'
  | 'invalid-url'
  | 'http-error'
  | 'parse-error';

const GITHUB_API_BASE = 'https://api.github.com';
const DEFAULT_HTTP_TIMEOUT_MS = 10_000;

/**
 * Redacts GitHub tokens, Bearer headers, and embedded URL credentials from strings.
 */
export function redactSensitiveTokens(
  message: string,
  knownSecrets: readonly string[] = [],
): string {
  let sanitized = message
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{12,})\b/g, '[REDACTED_TOKEN]')
    .replace(/\b(Bearer|token)\s+[A-Za-z0-9._\-]{8,}\b/gi, '$1 [REDACTED_TOKEN]')
    .replace(/(https?:\/\/)([^/\s@:]+):([^/\s@]+)@/gi, '$1***:***@');

  for (const secret of knownSecrets) {
    if (secret && secret.length >= 4) {
      sanitized = sanitized.split(secret).join('[REDACTED_TOKEN]');
    }
  }

  return sanitized.trim();
}

export function assertHttpsUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new GitHubApiError('invalid-url', 0, 'Invalid HTTPS URL.');
  }

  if (parsed.protocol !== 'https:') {
    throw new GitHubApiError('invalid-url', 0, 'Only HTTPS requests are permitted for GitHub.');
  }

  return parsed;
}

export class GitHubApiError extends Error {
  public constructor(
    public readonly kind: GitHubApiErrorKind,
    public readonly statusCode: number,
    message: string,
    public readonly rateLimit: GitHubRateLimitInfo = { remaining: null, resetIso: null },
  ) {
    super(redactSensitiveTokens(message));
    this.name = 'GitHubApiError';
  }
}

/**
 * Node.js HTTPS-only transport with strict protocol verification and bounded timeout.
 */
export class NodeHttpsTransport implements IHttpTransport {
  public request(options: HttpRequestOptions): Promise<HttpResponse> {
    const parsedUrl = assertHttpsUrl(options.url);
    const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;

    return new Promise((resolve, reject) => {
      const req = https.request(
        parsedUrl,
        {
          method: options.method,
          headers: options.headers,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const normalizedHeaders: Record<string, string | undefined> = {};
            for (const [key, value] of Object.entries(res.headers)) {
              normalizedHeaders[key.toLowerCase()] = Array.isArray(value)
                ? value.join(', ')
                : value;
            }
            resolve({
              statusCode: res.statusCode ?? 0,
              headers: normalizedHeaders,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        },
      );

      req.on('timeout', () => {
        req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
      });

      req.on('error', (error) => {
        reject(error);
      });

      if (options.body) {
        req.write(options.body);
      }

      req.end();
    });
  }
}

function parseRateLimit(headers: Readonly<Record<string, string | undefined>>): GitHubRateLimitInfo {
  const remainingRaw = headers['x-ratelimit-remaining'];
  const resetRaw = headers['x-ratelimit-reset'];

  const remaining =
    remainingRaw !== undefined && /^\d+$/.test(remainingRaw)
      ? Number.parseInt(remainingRaw, 10)
      : null;

  const resetIso =
    resetRaw !== undefined && /^\d+$/.test(resetRaw)
      ? new Date(Number.parseInt(resetRaw, 10) * 1000).toISOString()
      : null;

  return { remaining, resetIso };
}

function extractApiMessage(body: string): string {
  if (!body) {
    return '';
  }
  try {
    const parsed = JSON.parse(body) as { message?: unknown };
    return typeof parsed.message === 'string' ? parsed.message : '';
  } catch {
    return body.slice(0, 200);
  }
}

/**
 * Authenticated GitHub REST API & OAuth HTTPS client with rate-limit and token-safe error handling.
 */
export class GitHubApiClient {
  private lastRateLimit: GitHubRateLimitInfo = { remaining: null, resetIso: null };

  public constructor(private readonly transport: IHttpTransport = new NodeHttpsTransport()) {}

  public get latestRateLimit(): GitHubRateLimitInfo {
    return this.lastRateLimit;
  }

  public async get<T>(
    endpointPath: string,
    token?: string,
    timeoutMs: number = DEFAULT_HTTP_TIMEOUT_MS,
  ): Promise<GitHubApiResponse<T>> {
    const url = endpointPath.includes('://')
      ? endpointPath
      : `${GITHUB_API_BASE}${endpointPath.startsWith('/') ? '' : '/'}${endpointPath}`;

    assertHttpsUrl(url);

    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'GuitGuardX-Antigravity-Extension',
    };

    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    let response: HttpResponse;
    try {
      response = await this.transport.request({
        url,
        method: 'GET',
        headers,
        timeoutMs,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Network error contacting GitHub API.';
      throw new GitHubApiError('network', 0, redactSensitiveTokens(msg, token ? [token] : []));
    }

    const rateLimit = parseRateLimit(response.headers);
    if (rateLimit.remaining !== null || rateLimit.resetIso !== null) {
      this.lastRateLimit = rateLimit;
    }

    if (response.statusCode >= 200 && response.statusCode < 300) {
      try {
        const data = JSON.parse(response.body) as T;
        return { data, headers: response.headers, rateLimit };
      } catch {
        throw new GitHubApiError(
          'parse-error',
          response.statusCode,
          'GitHub returned an invalid JSON response.',
          rateLimit,
        );
      }
    }

    const apiMsg = redactSensitiveTokens(
      extractApiMessage(response.body),
      token ? [token] : [],
    );

    if (response.statusCode === 401) {
      throw new GitHubApiError(
        'unauthorized',
        401,
        apiMsg || 'GitHub credentials are invalid, expired, or revoked.',
        rateLimit,
      );
    }

    if (
      response.statusCode === 429 ||
      (response.statusCode === 403 &&
        (rateLimit.remaining === 0 || apiMsg.toLowerCase().includes('rate limit')))
    ) {
      const resetNote = rateLimit.resetIso
        ? ` (resets at ${new Date(rateLimit.resetIso).toLocaleTimeString()})`
        : '';
      throw new GitHubApiError(
        'rate-limited',
        response.statusCode,
        `GitHub API rate limit exceeded${resetNote}.`,
        rateLimit,
      );
    }

    if (response.statusCode === 403) {
      throw new GitHubApiError(
        'forbidden',
        403,
        apiMsg || 'GitHub access denied. Check token permissions.',
        rateLimit,
      );
    }

    if (response.statusCode === 404) {
      throw new GitHubApiError(
        'not-found',
        404,
        apiMsg || 'GitHub resource was not found or requires repository access.',
        rateLimit,
      );
    }

    throw new GitHubApiError(
      'http-error',
      response.statusCode,
      apiMsg || `GitHub API returned status ${response.statusCode}.`,
      rateLimit,
    );
  }

  public async postForm<T>(
    url: string,
    formParams: Readonly<Record<string, string>>,
    timeoutMs: number = DEFAULT_HTTP_TIMEOUT_MS,
  ): Promise<T> {
    assertHttpsUrl(url);
    const body = new URLSearchParams(formParams).toString();

    let response: HttpResponse;
    try {
      response = await this.transport.request({
        url,
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'GuitGuardX-Antigravity-Extension',
        },
        body,
        timeoutMs,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Network error contacting GitHub OAuth.';
      throw new GitHubApiError('network', 0, redactSensitiveTokens(msg));
    }

    if (response.statusCode < 200 || response.statusCode >= 300) {
      const apiMsg = redactSensitiveTokens(extractApiMessage(response.body));
      throw new GitHubApiError(
        'http-error',
        response.statusCode,
        apiMsg || `GitHub OAuth endpoint returned status ${response.statusCode}.`,
      );
    }

    try {
      return JSON.parse(response.body) as T;
    } catch {
      throw new GitHubApiError(
        'parse-error',
        response.statusCode,
        'GitHub OAuth endpoint returned invalid JSON.',
      );
    }
  }
}
