/**
 * Taking credentials out of text before it is logged.
 *
 * Error messages are the easiest place for a secret to leak: a driver quotes
 * the connection it tried, an HTTP client quotes the header it sent, a
 * validation error quotes the value it rejected. Nothing here is allowed to
 * reach a log, a tool result or an audit row.
 *
 * This is a last line, not the first: the code also never builds a message from
 * a secret (see `openClient`, which logs the error's message and never the
 * connection string). The patterns below catch the shapes that might still slip
 * through from a library.
 */

const PATTERNS: Array<[RegExp, string]> = [
  // Connection strings of any database scheme, with or without a password.
  [/\b(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s"'`]+/gi, "$1://[redacted]"],
  // Bearer tokens, as an Authorization header would carry them.
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]"],
  // Stripe-style keys and webhook signing secrets.
  [/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]+/g, "[redacted-key]"],
  [/\bwhsec_[A-Za-z0-9+/=_-]+/g, "whsec_[redacted]"],
  // Assignment forms: SECRET=value, "token": "value".
  [
    /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|API_KEY|DATABASE_URL)[A-Z0-9_]*)\s*[=:]\s*["']?[^\s"',}]+/g,
    "$1=[redacted]",
  ],
];

/** The same text with anything that looks like a credential replaced. */
export function redactSecrets(text: string): string {
  let safe = text;

  for (const [pattern, replacement] of PATTERNS) {
    safe = safe.replace(pattern, replacement);
  }

  return safe;
}

/** An error's message, redacted, for a log line. */
export function safeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactSecrets(message);
}
