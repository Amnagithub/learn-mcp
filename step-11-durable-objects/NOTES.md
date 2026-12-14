# Step 11 notes

Live server: https://learn-mcp-step-11.amna-build-mcp.workers.dev/mcp

## Practice

Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 D, 7 A, 8 B, 9 C, 10 C, 11 D, 12 B, 13 A, 14 C, 15 D

## What I did myself

I did the setup, deploy, testing in Claude and ChatGPT, and screenshots myself; Claude wrote the code and I read and reviewed it before deploying.

1. **Where state is allowed in a stateless server** — I kept the `/mcp` handler stateless (fresh server per request) and put the small per-user state (draft order + rate-limit counter) in a Durable Object instead of memory, KV, or Neon.
2. **Durable Objects in one picture** — I learned that a Durable Object is one named instance per key with its own storage and strongly consistent reads/writes, so two calls for the same user hit the same object in order.
3. **Defining and binding the `UserState` object** — I added the `UserState` Durable Object class, exported it from the Worker, and bound it in `cloudflare.config.ts` as a SQLite-backed DO (`USER_STATE`) alongside the existing `AuthService`.
4. **A draft order built over several tool calls** — I used `add_to_draft`, `view_draft`, `clear_draft`, and `submit_draft` to build an order across messages; `submit_draft` validates and creates the order through the existing create-order logic and clears the draft only after the order is saved.
5. **Per-user rate limits** — I enforced a per-user limit (20 write calls per minute) in `UserState` at the start of every write tool, returning a clear error that tells the model when to try again.
6. **Alarms for clean-up** — I set an alarm when a draft is saved so a draft left untouched for 24 hours is cleared; storage/alarm persist even if the object is evicted.
7. **A stateless handler with stateful objects behind it** — the MCP handler stays stateless, but each verified user gets their own DO named from `org:<orgId>:user:<userId>` (never from tool input), so users/companies never share state.
8. **Testing in Claude and ChatGPT** — I deployed, signed in fresh on the Step 11 deployment, seeded demo data for my org, tested the draft flow and rate limit in Claude and ChatGPT, and saved the screenshots (`claude.png`, `chatgpt.png`).

## Where it was hard

- **Customer name mismatch on submit.** My first submit failed with "no customer named \"Sara Khan\" in this company" because that name was not in my seeded demo data. The good part was the draft stayed after the failed submit (it only clears after a successful save), so I retried with an existing customer and the flow completed.
- **Fresh Step 11 sign-in/data.** Step 11 uses a new D1 auth DB, so I had to sign up again and seed demo data for my new Step 11 org before the draft could submit to a real customer.
- **Neon free-plan branch limit (again).** I could not create a new Neon branch, so Step 11 reused the existing Step 09 shared branch/Hyperdrive config and got its own D1/KV + DO resources.

## Reflection

What I learned: a stateless MCP server can still keep exact per-user state by putting it in a Durable Object named from the verified user/company, while business records stay in Neon.

What was hard and how I got past it: the draft submit failed at first because the customer name was not in my seeded data, but the draft stayed because it clears only after a successful save; I retried with an existing customer and confirmed the full flow in Claude and ChatGPT.

What I will learn next on my own: try a small per-user feature of my own (like a saved filter or quota) using a Durable Object and test what happens when two requests hit it at the same time.