import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare()],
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
