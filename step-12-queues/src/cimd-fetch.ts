/**
 * Client ID Metadata Documents (CIMD) let an AI app identify itself with an
 * HTTPS URL instead of registering first. The authorization server fetches that
 * URL, so a stranger chooses an address our Worker will request. That is the
 * shape of a server-side request forgery (SSRF) attack: an address inside a
 * private network would be fetched with our Worker's own access.
 *
 * Better Auth's own secure fetcher is for Node.js only. It resolves a hostname
 * once and connects to that exact address, which a Worker cannot do because
 * `fetch` hides the IP it connected to. What a Worker can do is refuse every
 * address that is not on this list, so the list is the boundary here. An
 * allowlist is stricter than the general rule, not equivalent to it.
 *
 * Start with the hosts the clients we test publish documents on. OpenAI uses
 * chatgpt.com; Anthropic's documents are on claude.ai and claude.com. If a
 * client is refused, the `console.warn` below names its host, and adding a host
 * is a reviewed change.
 */
const ALLOWED_HOSTS: readonly string[] = ["chatgpt.com", "claude.ai", "claude.com"];

/** 64 KiB: the plugin caps a metadata document at 5 KB and a JWKS at 64 KiB. */
const MAX_RESPONSE_BYTES = 64 * 1024;

const TIMEOUT_MS = 5_000;

/** Accepts the listed hosts and any of their subdomains. */
export function isAllowedClientMetadataHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return ALLOWED_HOSTS.some(
    (allowed) => host === allowed || host.endsWith(`.${allowed}`),
  );
}

/** The guard Better Auth calls before it fetches a client's document. */
export function isAllowedClientMetadataUrl(clientIdUrl: string): boolean {
  try {
    const url = new URL(clientIdUrl);
    return url.protocol === "https:" && isAllowedClientMetadataHost(url.hostname);
  } catch {
    return false;
  }
}

/**
 * The transport `cimd()` uses for metadata documents and for the keys a
 * document points at (`jwks_uri`).
 *
 * It has the same shape as `fetch`, which is what the plugin expects. It is
 * deliberately small: https only, no addresses off the allowlist, no redirects,
 * a size cap and a time limit. The plugin repeats some of these checks; both
 * layers stay because either one may change.
 */
export const fetchClientMetadataResource = async (
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : String(input));

  if (url.protocol !== "https:" || !isAllowedClientMetadataHost(url.hostname)) {
    // Never log the whole URL: a client chooses it, so it could carry anything.
    console.warn(`[cimd] refused client metadata host ${url.origin}`);
    throw new Error(
      `Refusing to fetch a client metadata document from ${url.origin}`,
    );
  }

  // Better Auth passes `redirect: "error"`, which the Workers runtime rejects
  // for every request ("Invalid redirect value"). Ask for "manual" instead and
  // decide below what to do with a 3xx answer.
  //
  // Keep the caller's own abort signal too: the plugin aborts a fetch that
  // outlives its budget, and our timeout must not disable that.
  const signal = init?.signal
    ? AbortSignal.any([init.signal, AbortSignal.timeout(TIMEOUT_MS)])
    : AbortSignal.timeout(TIMEOUT_MS);

  const response = await fetch(url, { ...init, redirect: "manual", signal });

  if (response.status >= 300 && response.status < 400) {
    // 304 Not Modified is how the plugin revalidates its cached copy with
    // If-None-Match. Every other 3xx is a redirect, which we never follow:
    // hand it back untouched so Better Auth refuses it.
    if (response.status === 304) {
      return new Response(null, { status: 304, headers: response.headers });
    }
    console.warn(`[cimd] refused redirect (${response.status}) from ${url.origin}`);
    return response;
  }

  if (response.body === null) {
    return response;
  }

  const body = await readCapped(response.body, MAX_RESPONSE_BYTES);

  // Rebuild the response because the body was read. Status and headers are
  // kept, so the plugin still sees the media type and cache headers it needs.
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
};

async function readCapped(
  body: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error(`Client metadata document is larger than ${limit} bytes`);
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
