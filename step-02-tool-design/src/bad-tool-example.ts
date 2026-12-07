// Deliberately bad example for the Step 02 comparison.
//
// This file is NOT imported by the Worker. It exists only to show what a
// vague, loosely specified tool looks like, so the comparison in NOTES.md can
// point at real code. Do not register it.
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * The bad version of a note-creating tool.
 *
 * - Name: "save" says nothing about notes.
 * - No description, so the model has nothing to match against a request.
 * - The schema accepts anything, so the model gets no guidance and the server
 *   gets no guardrail.
 * - No output schema, structured content or annotations.
 */
export function registerBadNoteTool(server: McpServer) {
  server.registerTool(
    "save",
    {
      // The `any` is deliberate: a loose schema is the point of this example.
      inputSchema: z.object({
        data: z.any(),
      }),
    },
    async ({ data }) => {
      return {
        content: [{ type: "text", text: String(data) }],
      };
    },
  );
}
