/**
 * Builds each React widget into one self-contained HTML file.
 *
 * The host renders a `ui://` resource in a sandboxed iframe with no network
 * access, so a widget cannot load React from a CDN. esbuild bundles React, the
 * widget and the `@modelcontextprotocol/ext-apps` client into one script, and
 * this script inlines that script in the HTML. The output is what the Worker
 * serves from `widgets/dist/`, which is build output and is git-ignored.
 *
 * Run it with `npm run build:widgets`; `dev`, `deploy`, `typecheck` and `test`
 * run it first so the HTML the Worker imports always exists.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = join(ROOT, "widgets", "dist");

const WIDGETS = [
  { entry: "orders-table", title: "Stockroom orders" },
  { entry: "sales-chart", title: "Stockroom sales chart" },
  { entry: "order-form", title: "Stockroom order form" },
  { entry: "task-status", title: "Stockroom report task" },
  { entry: "kpi-card", title: "Stockroom key numbers" },
  { entry: "dashboard", title: "Stockroom dashboard" },
  { entry: "plan-usage", title: "Stockroom plan and usage" },
] as const;

function page(title: string, script: string): string {
  // A literal `</script` inside the bundle would end the tag early.
  const safeScript = script.replace(/<\/script/gi, "<\\/script");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
</head>
<body>
<div id="root"></div>
<script>${safeScript}</script>
</body>
</html>
`;
}

async function main(): Promise<void> {
  await mkdir(OUT_DIR, { recursive: true });

  for (const widget of WIDGETS) {
    const result = await build({
      entryPoints: [join(ROOT, "widgets", `${widget.entry}.tsx`)],
      bundle: true,
      write: false,
      format: "iife",
      platform: "browser",
      target: ["es2022"],
      jsx: "automatic",
      minify: true,
      legalComments: "none",
      // React reads this at bundle time; there is no Node `process` in a page.
      define: { "process.env.NODE_ENV": '"production"' },
      logLevel: "silent",
    });

    const script = result.outputFiles?.[0]?.text;
    if (!script) throw new Error(`esbuild produced no output for ${widget.entry}`);

    const html = page(widget.title, script);
    await writeFile(join(OUT_DIR, `${widget.entry}.html`), html, "utf8");
    console.log(
      `${widget.entry}.html — ${(Buffer.byteLength(html) / 1024).toFixed(1)} KB`,
    );
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
