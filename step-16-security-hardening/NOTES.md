# Step 16 notes

Live server: https://learn-mcp-step-16.amna-build-mcp.workers.dev/mcp

Client support: everything in this step works in any client, because the hardening is server-side. The confirmation forms need a client with elicitation support (Claude supports it); without it, the tools fall back to the sealed-token second call.

## Practice

Practice: 1 B, 2 C, 3 B, 4 C, 5 A, 6 D, 7 B, 8 A, 9 C, 10 D, 11 D, 12 C, 13 A, 14 D, 15 B

## What I did myself

I did the setup, deploy, testing in Claude and ChatGPT, and screenshots myself; Claude wrote the code and I read and reviewed it before deploying.

1. **Threat modelling an MCP server** - I wrote `SECURITY.md`: the assets, who can call the server, the entry points, the trust boundaries and nine ranked risks, each with its control and the test that proves it.
2. **Tokens: issuer, audience, expiry and no passthrough** - the token is checked for signature, issuer, audience (this `/mcp` URL only) and expiry; a token minted for another server is refused with 401. The server never forwards the user's token: it reaches Neon with its own Hyperdrive credentials.
3. **Least-privilege tools, scopes and confirmations with elicitation** - each tool does one job, admin tools re-read the role from D1, and destructive tools are marked. Per-tool OAuth scopes are documented as the next step, because the auth server issues only standard OIDC scopes today; `requireScopes` checks the token's scopes but leaves the database role check to us. `approve_report` and `cancel_report` return `input_required` with a form that asks the person to type the run ID, and `requestState` is HMAC-sealed with `CONFIRM_SECRET`, binding company, user, tool, an arguments hash, an expiry and a nonce. A client without elicitation gets a sealed token for a second call.
4. **Input validation and output handling** - schemas stay bounded (lengths, ranges, enums, max page sizes), the CSV is capped at 100 KB and 200 rows, and outsider text is escaped and bounded inside `<untrusted label="...">` before the model sees it.
5. **Prompt injection through data, imports, events and widgets** - a customer or product name that contains instructions stays one literal field, is matched against the catalog as a SQL parameter (so it matches nothing and writes nothing), and is rendered as text by the widgets (React escapes it; no widget uses innerHTML).
6. **Secrets, rate limits and audit logs** - log text is redacted (connection strings, bearer tokens, key assignments), the audit log records user, company, tool, outcome and duration in a new Neon table (never arguments or results), and the per-user write limit runs in the Durable Object.
7. **Proving each fix with tests** - 214 tests pass, including the new `test/security.test.ts`; `SECURITY.md` maps each risk to its test, and `npm run matrix` proves row-level security across two tenants. I also tested the live confirmations: the real sealed token cancelled a run, a made-up token was refused, and another company's run ID answered "not found".

## Where it was hard

- **A confirmation is client-held state, not a fact.** The first design trusted the form's answer. The correct design treats `requestState` as attacker input: sign it, bind it to the exact company, user, tool and arguments, expire it, and still re-check the role in the database afterwards.
- **Proving "no write" from injected text without a database.** The test runtime has no Neon, so the injection test proves the parts that are pure: the injected name stays one literal CSV field, the catalog lookup is a `$2` parameter with exact matching, the row rules still reject it, and the event envelope keeps the name as a value. The write refusal itself rests on those plus RLS, which `npm run matrix` proves.
- **A slow test that was really a network wait.** The event-consumer test timed out because a best-effort database write in the "sender removed" path waited on a connection the test runtime cannot have. Removing that write (the next order re-sends the outbox) made the refusal path fast and simpler.
- **Keeping the audit log useful and safe at the same time.** Logging arguments would answer "what did they change" but would keep customer phone numbers and tokens forever; the log stores who, tool, outcome and duration, and the details stay in the tool result where access is checked.

## Reflection

What I learned: security here is not one feature but a set of separate guards - token checks, per-tool roles, row-level security, sealed confirmations, redaction - and each one assumes the others can fail, while a threat model is what names the risks they answer.

What was hard and how I got past it: the hardest part was the confirmation state, because it looks like server state but comes back from the client; binding it to the company, user, tool, arguments and an expiry, then still checking the role in the database, is how I got past it - and a real cancel showed both paths: the sealed token worked and a made-up one was refused.

What I will learn next on my own: I want to add per-tool OAuth scopes once the auth server issues them, and try a real webhook receiver with Standard Webhooks signatures for the Events extension.
