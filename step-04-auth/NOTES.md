# Step 04 notes

**Live MCP endpoint:** https://learn-mcp-step-04.amna-build-mcp.workers.dev/mcp

The step 3 notes server, now with sign-in. Every call to `/mcp` needs an access token, every user belongs to a company, and the company and role come from the verified token rather than from anything a tool is told.

## What is now in front of the notes

| Piece | What it does here |
| --- | --- |
| Better Auth on D1 (`AUTH_DB`) | users, sessions, OAuth clients, consents |
| `jwt` plugin | signs access tokens; publishes the keys at `/api/auth/jwks` |
| `mcp` plugin | the OAuth 2.1 authorization server and the protected-resource metadata |
| `cimd` plugin | clients identify themselves with a URL (Client ID Metadata Document) |
| `organization` plugin | the company (tenant), memberships and roles |

The notes tools and resources did not change shape. What changed is where their keys come from: `org:<orgId>:user:<userId>:note:<id>`, built from the token.

## Decisions I made, and why

**Client ID Metadata Documents only; Dynamic Client Registration is off.** DCR lets anyone register a client, and nothing proves who runs it. With CIMD the client's identity is a document at an HTTPS address, so the address itself is the check. The fetcher allows `chatgpt.com`, `claude.ai` and `claude.com` and their subdomains, and logs a refused origin (never the whole URL, which the client chooses).

**Email and password, no email verification.** There is no mail provider in this stack, so a verification link could not be sent. Step 16 revisits it. Sign-up creates one personal company with the creator as `admin`, in a `databaseHooks.user.create.after` hook, so a user can never exist without a company.

**No switch-company tool.** The company is whatever was chosen when the user connected, and it is re-read from D1 on every request. A user who is removed from a company, or demoted, is refused on their next call rather than when their token expires.

**Prompt 9 (SSO) skipped.** SSO belongs to companies with an identity provider; this step has no enterprise tier yet, and a fake IdP would teach the wrong thing. Enterprise-Managed Authorization (the client-side counterpart for a company's own agent platform) is a different feature from SSO and is not part of this step either. Both are worth revisiting when step 7 gives companies a tier.

## The finding that changed the build: Workers Free gives 10 ms of CPU

Sign-in failed in the browser with "Failed to fetch", and later the connectors connected but saw no tools. Three separate faults were behind those two symptoms.

**Fault 1: the Worker ran out of CPU.** `wrangler tail` showed `POST /api/auth/sign-in/email` ending with `outcome: exceededCpu` and Cloudflare's `error code: 1102`. Measured in the same runtime as the deployed Worker:

| What a sign-in spends CPU on | Cost |
| --- | --- |
| Better Auth's own setup for one request | ~24 ms (a route that does nothing) |
| Password hash, scrypt (the default) | ~116 ms to hash, ~94 ms to verify |
| Native `node:crypto` scrypt instead of the JavaScript one | ~104 ms (no help: Workers runs it on the same thread) |
| PBKDF2-SHA256 at 100k iterations | ~64 ms |
| PBKDF2-SHA256 at 20k iterations | ~11 ms |

Workers Free allows **10 ms of CPU per request**. A 20k-iteration PBKDF2 sign-in would still need about 37 ms, so weakening the hash would have cost security and still failed. Rather than trade one for nothing, auth now runs in a **Durable Object**, which gets **30 s of CPU per request on the same free plan** (Cloudflare's Durable Objects limits page). The password hash stays at full strength.

Measured live after the change, from `wrangler tail`:

| Request | CPU | Outcome |
| --- | --- | --- |
| `POST /api/auth/sign-up/email` (the Worker's part) | 0 ms | ok |
| the Durable Object doing that sign-up | 97 ms | ok |
| `POST /api/auth/sign-in/email` (the Worker's part) | 1–2 ms | ok |
| `POST /mcp` with no token | 4–11 ms (up to 57 ms in the first run) | ok |

**This is a deliberate detour.** Durable Objects are step 11's topic and step 11 uses them for their real purpose (per-user state). Here the object holds no state at all; it exists only to borrow a bigger CPU budget, because the alternative was a weaker password hash or a paid plan. `src/auth-service.ts` says so in its first comment.

**Fault 2: the sign-in page finished the authorize request the wrong way.** The page signed the user in and then called `/api/auth/oauth2/continue`. Better Auth's documented contract is that the signed `oauth_query` travels **with** the sign-in (or sign-up) call, and that call resumes the connector's authorize request. The page now sends it and follows the `url` it gets back (`/consent` the first time, then the client's redirect). Without this, even a successful sign-in would have left the connector unlinked.

**Fault 3: the resource server expected the wrong issuer.** OAuth completed in both clients but neither saw any tools. The authorization server publishes `issuer: <origin>/api/auth` in its metadata (Better Auth mounts its routes under `/api/auth`), and every access token carries that `iss`. `/mcp`, however, was told to expect the bare origin, so every token was refused after a successful sign-in. A client reports that as "connected, but no tools". `tokenIssuer()` in `src/auth-options.ts` now holds the one value, and a test pins that a token with the bare origin as `iss` is refused.

**Smaller fault: no CORS.** `/mcp` and the discovery documents had no CORS headers and a preflight got a bare 401, which a browser reports as a network error. `OPTIONS` on `/mcp` and `/.well-known/*` is now answered before auth, and those responses carry `Access-Control-Allow-Origin: *` with the MCP headers. A wildcard is safe here because the token travels in `Authorization`, never in a cookie, and `Access-Control-Allow-Credentials` stays off.

## Things worth knowing when reading the code

- **The pages are the only server-rendered HTML.** `/sign-in` and `/consent` are plain HTML with a few lines of inline JavaScript. They never interpolate the query string into the page; the script reads `location.search` and writes with `textContent`. CSP is `default-src 'none'` with inline style and script only.
- **Better Auth is built per request**, not once per isolate. A long-lived instance holds state, and Better Auth's own notes describe cached instances hanging later requests. The object does the same: one instance per request, inside the object.
- **The CIMD cache lasts one request.** Because the auth instance is per request, the plugin's in-memory cache and budget never span two requests, so each authorize call re-fetches a client document. Fine at bootcamp traffic; a shared cache would need a Durable Object or KV, and would have to be per client.
- **Notes created before the tenant prefix are invisible.** Prompt 6 moved keys from `note:<id>` to `org:<orgId>:user:<userId>:note:<id>`, so older local notes stayed behind under the old prefix. The remote KV was empty, so nothing was lost live.
- **One Durable Object per client address.** Requests are spread by `cf-connecting-ip`, so one slow sign-in cannot queue everyone else's. Nothing is stored between requests, so any object can serve any step: the OAuth request state is signed into the query string.
- **`/mcp` still builds an auth instance on the Worker** for `requireMcpAuth`, which measured 4–11 ms of CPU in the latest run and up to 57 ms in the first. It passed on every call, but it is the closest thing left to the free-plan line. If it ever starts failing, the next move is to verify tokens in the object too.

## Live checks after deploying (version `51f5f77f-ac9a-4d6b-90fe-517377aaf6f5`, the issuer fix)

- `POST /api/auth/sign-up/email` → `200`, sets `__Secure-better-auth.session_token`.
- `POST /api/auth/sign-in/email` with the same password → `200`, sets the session cookie.
- `GET /api/auth/ok` → `200`, through the object.
- `OPTIONS /mcp` → `204` with `access-control-allow-origin: *` and the MCP headers.
- `GET /.well-known/oauth-protected-resource/mcp` → `200` with CORS.
- `POST /mcp` with no token → `401` with `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/mcp"`, readable from another origin.
- The whole browser path, driven with a script against the live server: `authorize` → `/sign-in?sig=…` → sign-up carrying `oauth_query` → `/consent` → consent accepted → the client's redirect URI with an authorization code. The final token exchange refused my script with `client registered for private_key_jwt cannot use none`, which is correct: only ChatGPT holds the key that exchange needs.
- `GET /sign-in` still sends `cache-control: no-store`, the CSP above and `referrer-policy: no-referrer`.
- After the issuer fix, both clients completed the flow themselves: sign-in, consent, "Allow", then a tool call. Claude listed two notes and ChatGPT four (see the screenshots below).
- D1 after those sign-ins: ten memberships, every one `admin`, and not one user without a company. The sign-up hook held for every account.

## Tests

`npm test` runs 29 tests in the Workers runtime:

- 11 protocol and tenancy tests: the 401 challenge, a token minted for the wrong issuer refused, the four notes tools, a missing note answered with a recoverable error, no state between concurrent requests, notes as resources, a not-found resource error, the `summarize_notes` prompt, one user's notes invisible to another user, and `list_company_members` refused to a member but allowed to an admin.
- 5 tests for the browser path: an auth route answered through the object, the session cookie surviving the round trip, the sign-in page sending `oauth_query` (and no longer calling `oauth2/continue`), the CORS preflight, and CORS on the protected-resource document.
- 13 tests for the Client ID Metadata transport: 301, 302, 303, 307 and 308 each refused without a second request, 304 let through, a document body passed unchanged, an oversized document refused, a host off the allowlist refused without a fetch, plain `http` refused, and the allowlist itself rejecting a lookalike host and a value that is not a URL.

## Testing in the clients

Both clients connected and then used the notes. Four screenshots are in this folder, because one picture cannot show "signed in" and "used the notes" at once.

| File | Client | What it shows |
| --- | --- | --- |
| `claude-signin.png` | Claude | the connector's sign-in page, opened in the Claude desktop app and filled with the test account |
| `claude1.png` | Claude | Claude asking to run `create_note`, with the connector named underneath ("Create a note from Amna-build-mcp MCP") |
| `claude.png` | Claude | `list notes` answered with that account's notes and their creation times |
| `chatgpt.png` | ChatGPT | `list notes` answered with four notes, newest first, each with its text and date |

The two lists hold different rows even though the same test prompts were typed into both (two notes in Claude, four in ChatGPT), because each client was signed in under a different account while testing. That is the per-user key doing its job: `org:<orgId>:user:<userId>:note:<id>` gives every account its own list, so the same words in two clients make two separate notes rather than one shared note.

**What the consent page does and does not offer.** It shows who is signed in and what the client asks for — name, email, and staying connected while away, which are `profile`, `email` and `offline_access`. Cancelling sends the client `access_denied`, and the client's next move is to close the window and return to the app, which reads as "cancel just goes back to the desktop app". That is correct: denying ends the flow, so there is nothing left for the server to show. What the page is missing is a "not you? sign out" link, so changing accounts means clearing the Worker's cookies first. Step 16 is the place to add it with the rest of the account flows.

**MCP Inspector:** the Inspector refuses this server with *"Incompatible auth server: does not support dynamic client registration"*. That is expected with Dynamic Client Registration off: the Inspector still registers itself that way rather than using a Client ID Metadata Document, which is the path Claude and ChatGPT take. The Inspector is not a testing target for this step, so the check was made with the two clients instead.

## Project defence (milestone 4)

[Project defence video](https://drive.google.com/file/d/1w5h_JxazWASUeosoRrU5oGC4cafScxGy/view?usp=sharing) (recorded 9 December 2026) — up to five minutes, covering four things: that it works in both clients; one tool end to end (`create_note` → `list_notes`, and where the KV key comes from); one tenant-isolation decision (the company travels inside the signed token, is re-read from D1 on every request, and is part of every key); and one change I made (auth moving into a Durable Object, or the issuer fix).

## Practice questions

`Practice: 1 B, 2 C, 3 D, 4 A, 5 B, 6 C, 7 A, 8 D, 9 C, 10 A` — **10 of 10**, marked against the step README after answering all ten without AI and with no code open.

## Reflection

1. I learned how a remote MCP server proves who is calling: an OAuth flow where the company arrives inside a signed token, instead of a company id the model could choose.
2. The hard part was that the sign-in failed with a message that pointed at the browser, while the cause was the server running out of CPU. What got me past it was reading the live logs instead of guessing, measuring each candidate fix, and accepting a bigger change (running auth in a Durable Object) rather than a weaker password hash. The second hard part looked like success: both clients said "connected" and offered no tools, because the server expected one issuer name and its own tokens carried another. Comparing what the server published in its metadata with what it checked found that in one step.
3. Next, I want to learn how row-level security in Neon keeps one company's rows away from another, which is where step 5 and step 6 go.
