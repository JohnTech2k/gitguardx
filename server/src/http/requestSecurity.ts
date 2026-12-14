import * as http from 'node:http';
import { ServerConfig } from '../config/env';

export const FORBIDDEN_QUERY_TOKEN_KEYS = new Set([
  'token',
  'access_token',
  'session',
  'session_token',
  'invite',
  'invite_code',
  'auth',
]);

export function isRequestHttps(req: http.IncomingMessage, config: ServerConfig): boolean {
  if ('encrypted' in req.socket && Boolean((req.socket as { encrypted?: boolean }).encrypted)) {
    return true;
  }
  if (config.trustProxyHttps) {
    const forwarded = req.headers['x-forwarded-proto'];
    if (typeof forwarded === 'string') {
      const firstProto = forwarded.split(',')[0]?.trim().toLowerCase();
      return firstProto === 'https';
    }
  }
  return false;
}
