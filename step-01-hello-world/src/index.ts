import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const SERVER_NAME = "learn-mcp-step-01";
const SERVER_VERSION = "1.0.0";

/**
 * Builds a fresh MCP server for one request.
 *
 * This is a factory, not a singleton on purpose: the 2026-07-28 spec has no
 * sessions, so two requests can be answered at the same time by different
 * copies of this Worker. A shared server object would let one request see
 * another request's data.
 */
function createServer() {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  server.registerTool(
    "greet",
    {
      title: "Greet a person",
      description:
        "Return a friendly greeting for one person. Use this when the user asks you to greet someone, say hello to a person by name, or wants a sample greeting from Stockroom.",
      inputSchema: z.object({
        name: z
          .string()
          .min(1)
          .max(100)
          .describe("The name of the person to greet, for example 'Ayesha'."),
      }),
      outputSchema: z.object({
        greeting: z.string().describe("The greeting text that was returned."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current date and time. Use this when the user asks what time it is, optionally in an IANA time zone such as Asia/Karachi or Europe/London. Defaults to UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "IANA time zone name, for example 'Asia/Karachi'. Leave it out for UTC.",
          ),
      }),
      outputSchema: z.object({
        timezone: z.string(),
        iso: z.string(),
        formatted: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const tz = timezone ?? "UTC";
      const now = new Date();

      try {
        const formatted = new Intl.DateTimeFormat("en-GB", {
          timeZone: tz,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);

        return {
          content: [{ type: "text", text: `${formatted} (${tz})` }],
          structuredContent: { timezone: tz, iso: now.toISOString(), formatted },
        };
      } catch {
        // An unknown time zone is the user's mistake, not a server crash, so
        // answer with a recoverable error the model can explain and retry.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown time zone "${tz}". Use an IANA name such as Asia/Karachi, or leave it out for UTC.`,
            },
          ],
        };
      }
    },
  );

  return server;
}

// Created once, when the Worker starts. It holds no request data: every call
// runs the factory above, so concurrent requests never share a server.
const handler = createMcpHandler(createServer);

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler;
