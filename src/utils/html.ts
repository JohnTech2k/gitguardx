import { randomBytes } from 'node:crypto';

const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/**
 * Escapes untrusted text before inserting into HTML templates.
 */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPE_MAP[char] ?? char);
}

/**
 * Generates a cryptographic nonce for Webview Content-Security-Policy headers.
 */
export function createNonce(): string {
  return randomBytes(16).toString('hex');
}
