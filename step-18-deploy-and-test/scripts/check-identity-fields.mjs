/**
 * Rule 4 of ARCHITECTURE.md, as a real parse instead of a grep:
 * no tool's INPUT schema may have an orgId, organizationId, tenantId or
 * userId field.
 *
 * A plain text search cannot tell an input schema from an output schema, and
 * the member list legitimately returns a userId. So this walks each
 * `inputSchema: z.object({ ... })` block, counting braces to find its end,
 * and only then looks for the forbidden fields inside it.
 *
 * Exits 1 with file and line for each violation, 0 when clean, and 2 when it
 * cannot read the source (so a broken run never looks like a pass).
 */
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FORBIDDEN = /\b(orgId|organizationId|tenantId|userId)\s*:\s*z\./;
const START = "inputSchema: z.object(";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

async function files(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const found = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await files(path)));
    else if (entry.name.endsWith(".ts")) found.push(path);
  }
  return found;
}

let violations = 0;

try {
  for (const file of await files(root)) {
    const text = await readFile(file, "utf8");
    let index = text.indexOf(START);

    while (index !== -1) {
      // The block starts at the "{" after "z.object(".
      const open = text.indexOf("{", index + START.length);
      let depth = 0;
      let end = open;

      for (; end < text.length; end += 1) {
        if (text[end] === "{") depth += 1;
        if (text[end] === "}") {
          depth -= 1;
          if (depth === 0) break;
        }
      }

      const block = text.slice(open, end + 1);
      const lines = text.slice(0, index).split("\n").length;
      const match = FORBIDDEN.exec(block);

      if (match) {
        console.log(
          `FAIL [rule 4 identity in input] ${file}:${lines} inputSchema has ${match[1]}`,
        );
        violations += 1;
      }

      index = text.indexOf(START, index + START.length);
    }
  }
} catch (error) {
  console.error(`FAIL [rule 4 identity in input] could not read the source: ${error.message}`);
  process.exit(2);
}

process.exit(violations > 0 ? 1 : 0);
