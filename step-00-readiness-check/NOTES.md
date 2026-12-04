# Step 00: Readiness Check — My Notes

## Purpose

Step 00 checks whether I have the seven skills the later steps assume: Git and
GitHub, the terminal, reading TypeScript, HTTP and JSON, SQL basics, keeping
secrets safe, and working with an AI coding agent on my local clone. It is not
graded. I finish it by recording my results here and tagging the step.

## Tools

| Command | Version |
| --- | --- |
| `node --version` | v24.22.3 |
| `npm --version` | 12.2.3 |
| `git --version` | 2.54.0.windows.1 |
| `npx wrangler --version` | 4.170.0 |

Node.js is above the 24.22.1 minimum the MCP Inspector needs.

## Results

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes — forked, cloned and read a diff; commit, tag and push done in GitHub Desktop after these notes | None — no separate book sections were needed. I followed the Step 00 README instructions and completed the guided practical exercises. |
| 2. The terminal | Yes | None — no separate book sections were needed. I followed the Step 00 README instructions and completed the guided practical exercises. |
| 3. Reading TypeScript | Yes | None — no separate book sections were needed. I followed the Step 00 README instructions and completed the guided practical exercises. |
| 4. HTTP, JSON and APIs | Yes | None — no separate book sections were needed. I followed the Step 00 README instructions and completed the guided practical exercises. |
| 5. SQL basics | Yes | None — no separate book sections were needed. I followed the Step 00 README instructions and completed the guided practical exercises. |
| 6. Keeping secrets safe | Yes | None — no separate book sections were needed. I followed the Step 00 README instructions and completed the guided practical exercises. |
| 7. Working with Claude in a Claude project (adapted to OpenCode) | Yes | None — no separate book sections were needed. I followed the Step 00 README instructions and completed the guided practical exercises. |

## What I practised

**1. Git and GitHub.** Forked panaversity/learn-mcp to my own account, cloned my
fork with GitHub Desktop, and read a diff in the History tab before accepting
anything. I did the commit, tag and push myself in GitHub Desktop, never through
the agent.

**2. The terminal.** Ran the four version commands, changed directory, and read
output and errors. Set an environment variable in PowerShell
(`$env:STOCKROOM_ENV = "dev"`), read it back, then opened a new window and saw it
print nothing. That is because an environment variable belongs to a running
process, and a new terminal is a new process.

**3. Reading TypeScript.** Read the `checkStock` function and answered its three
questions. I traced how the Zod schema rejects `quantity: 2.5` because of
`.int()`, so the function returns before `fetch` is ever called. I also traced
the 404 branch, where `res.ok` is false and the function returns an error message
instead of reading the body.

**4. HTTP, JSON and APIs.** Ran
`curl.exe -i https://api.github.com/repos/panaversity/learn-mcp` and reported
seeing `HTTP 200 OK`, `content-type: application/json`, and
`"default_branch": "main"` in the JSON body. I also predicted that a repository
that does not exist returns `404`, and I know that an `Authorization: Bearer`
header carries a token without putting it in the URL. The raw terminal output was
not kept, so these are my reported results.

**5. SQL basics.** Predicted the result of a `SELECT` with `JOIN`, `WHERE` and
`GROUP BY`: Karachi Foods, 500. Lahore Traders does not appear because `WHERE`
removes its only order (total 50) before the grouping happens.

**6. Keeping secrets safe.** Locally, secrets live in `.dev.vars`, which
`.gitignore` keeps out of git; I commit `.dev.vars.example` with placeholders
instead. In production they are set with `wrangler secret put NEON_URL`. If I
ever push a real key, I rotate it first, because a public fork may already have
been copied, and deleting the commit does not undo that.

**7. Working with an AI coding agent (adapted).** The README's check assumes a
Claude project. I use OpenCode instead, so I practised the same safety workflow
there: confirming the agent works on my local clone, keeping a written
"never commit or push" rule, requiring a plan and per-command approval, loading
the `build-mcp-server` skill myself, and asking it which deployment model fits a
server Claude and ChatGPT reach over the internet. It answered: a remote server
over HTTP. The question caused no file edits, and I verified in GitHub Desktop
that no commit existed that I did not make.

## Limitations and adaptations

- Check 7 was done in OpenCode, not a Claude project. The safety behaviours are
  the same, but the tool is different, and this is an adaptation of the README's
  test rather than the test itself.
- The `build-mcp-server` skill is older than the bootcamp: it names SDK v1 and
  the deprecated `McpAgent` class. The bootcamp uses `createMcpHandler` with SDK
  v2, and where the skill and a step disagree, I follow the step.
- The agent's "never commit" rule is an instruction, not a technical limit. The
  real protection is that I approve every command and refuse anything Git-related.
- The Check 4 `curl` output was not saved in the conversation, so those results
  are recorded as what I reported seeing, not as independently verified output.

## Reflection

What I learned: I learned the basic foundations needed to start building MCP
applications. I practised using Git and GitHub, working with the terminal,
reading TypeScript, understanding HTTP requests and APIs, writing basic SQL
queries, and keeping API keys and database credentials safe. I also learned why
AI coding agents need clear instructions, permission boundaries, and human
approval before taking action.

What was hard and how I got past it: Understanding some technical concepts was
challenging at first, especially environment variables, HTTP authentication, SQL
filtering and grouping, and the difference between an AI agent's instructions
and its actual permissions. I got past these difficulties by practising step by
step, asking questions, checking command outputs, and learning from examples.

What I will learn next on my own: I want to learn how to build MCP servers using
the current MCP SDK v2, understand tools, resources and prompts, practise
testing with MCP Inspector, and learn how to deploy a remote MCP server over
HTTP.
