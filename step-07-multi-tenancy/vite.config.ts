import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare()],
  server: {
    // `cf dev` serves the Worker on 5173 by default; this step keeps the 8787
    // address that `.dev.vars` names, so the OAuth issuer Better Auth builds
    // locally matches the page the browser actually opens.
    port: 8787,
    strictPort: true,
  },
  resolve: {
    // Better Auth's and the MCP SDK's code imports `zod/v4`, while this server
    // imports `zod`. Zod 4 ships those as two separate entry points with their
    // own class identities, so a schema built by one copy is not recognised by
    // the other and the Worker dies at startup with "ZodLazy is not a
    // constructor". Pointing both specifiers at the one package gives the
    // bundle a single copy of Zod.
    alias: {
      "zod/v4": "zod",
    },
  },
});
