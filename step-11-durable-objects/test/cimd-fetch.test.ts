import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchClientMetadataResource,
  isAllowedClientMetadataUrl,
} from "../src/cimd-fetch";

/**
 * A Client ID Metadata Document is fetched from an address a stranger chose, so
 * this transport is the boundary that keeps the Worker from following a
 * redirect into somewhere it should not go. Each rule gets its own test because
 * a single changed line here is enough to reopen the hole.
 *
 * `fetch` is replaced rather than a server stood up: the rule under test is
 * what our code asks for and what it does with the answer.
 */

const CLIENT = "https://claude.ai/.well-known/oauth-client.json";

function stubFetch(status: number, body: BodyInit | null = null) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];

  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input instanceof Request ? input.url : input),
        init,
      });
      return new Response(status === 304 ? null : body, { status });
    },
  );

  return calls;
}

describe("client metadata transport", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([301, 302, 303, 307, 308])(
    "refuses a %i redirect instead of following it",
    async (status) => {
      const calls = stubFetch(status, "somewhere else");

      const response = await fetchClientMetadataResource(CLIENT);

      // One request only: following the redirect would be a second one.
      expect(calls).toHaveLength(1);
      // The 3xx goes back untouched, so Better Auth's own check refuses it.
      expect(response.status).toBe(status);
      // Better Auth asks for `redirect: "error"`, which the Workers runtime
      // rejects outright, so the transport has to ask for "manual" itself.
      expect(calls[0]?.init?.redirect).toBe("manual");
    },
  );

  it("lets a 304 Not Modified through, so a cached document can be reused", async () => {
    const calls = stubFetch(304);

    const response = await fetchClientMetadataResource(CLIENT);

    expect(response.status).toBe(304);
    expect(calls).toHaveLength(1);
  });

  it("returns a document's body and status unchanged", async () => {
    stubFetch(200, JSON.stringify({ client_id: CLIENT }));

    const response = await fetchClientMetadataResource(CLIENT);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ client_id: CLIENT });
  });

  it("refuses a document larger than the cap", async () => {
    stubFetch(200, "x".repeat(65 * 1024));

    await expect(fetchClientMetadataResource(CLIENT)).rejects.toThrow(
      /larger than/,
    );
  });

  it("refuses a host that is not on the allowlist, without calling fetch", async () => {
    const calls = stubFetch(200, "{}");

    await expect(
      fetchClientMetadataResource("https://client.example/oauth-client.json"),
    ).rejects.toThrow(/Refusing to fetch/);
    expect(calls).toHaveLength(0);
  });

  it("refuses plain http even on an allowed host", async () => {
    const calls = stubFetch(200, "{}");

    await expect(
      fetchClientMetadataResource("http://claude.ai/oauth-client.json"),
    ).rejects.toThrow(/Refusing to fetch/);
    expect(calls).toHaveLength(0);
  });
});

describe("client metadata allowlist", () => {
  it("accepts the clients we support, including their subdomains", () => {
    expect(isAllowedClientMetadataUrl("https://claude.ai/client.json")).toBe(true);
    expect(isAllowedClientMetadataUrl("https://api.claude.ai/client.json")).toBe(true);
    expect(isAllowedClientMetadataUrl("https://chatgpt.com/oauth/client.json")).toBe(true);
    expect(isAllowedClientMetadataUrl("https://CLAUDE.COM/client.json")).toBe(true);
  });

  it("refuses a lookalike host that merely ends in an allowed name", () => {
    // The host is matched on its own dots, so a name that is not a subdomain of
    // an allowed host cannot slip through.
    expect(isAllowedClientMetadataUrl("https://evilclaude.ai/client.json")).toBe(false);
    expect(isAllowedClientMetadataUrl("https://claude.ai.evil.example/client.json")).toBe(false);
  });

  it("refuses anything that is not a URL", () => {
    expect(isAllowedClientMetadataUrl("not a url")).toBe(false);
  });
});
