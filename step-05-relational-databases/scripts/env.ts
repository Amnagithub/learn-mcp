/**
 * The things every Node script in this project needs before it connects: where
 * the database is, and how long the connection is allowed to take.
 *
 * Both live here so the migration runner and the seed script cannot disagree
 * about which `.dev.vars` they read or how they wait for Neon. Neither ever
 * prints the connection string.
 */
import { readFile } from "node:fs/promises";
import * as net from "node:net";
import * as nodePath from "node:path";
import * as nodeUrl from "node:url";

/**
 * String paths, not `URL` objects.
 *
 * The Worker types and Node's types each declare a `URL`, and they disagree on
 * one method, so a `URL` built here is not the `URL` `fs` expects.
 */
const SCRIPT_DIR = nodePath.dirname(nodeUrl.fileURLToPath(import.meta.url));

/** The step folder, which holds `.dev.vars`, `db/` and `scripts/`. */
export const PROJECT_ROOT = nodePath.join(SCRIPT_DIR, "..");

const DEV_VARS = nodePath.join(PROJECT_ROOT, ".dev.vars");

/**
 * How long each resolved address gets before Node moves to the next.
 *
 * A hostname can resolve to several addresses, and Node tries them one after
 * another, giving each `autoSelectFamilyAttemptTimeout` — 250 ms by default.
 * Neon's pooled host resolves to three IPv4 addresses, and from this machine a
 * TCP handshake to them takes about 290 ms, so the default abandons all three
 * a moment before the first would succeed. The run then fails with `ETIMEDOUT`
 * and an empty message, which says nothing about the real cause.
 *
 * Two seconds is far above the measured time and still fails promptly when a
 * branch really is unreachable. This belongs here and not in `src/db.ts`: the
 * setting is a property of Node's client, and the Worker's sockets are
 * Cloudflare's, which have no such knob.
 */
export const CONNECT_ATTEMPT_TIMEOUT_MS = 2_000;

/** Call once, before the first connection. */
export function prepareNodeConnections(): void {
  net.setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_TIMEOUT_MS);
}

/**
 * The connection string, and where it came from. The value itself is never
 * printed; only the source is reported.
 */
export async function readDatabaseUrl(): Promise<{ url: string; source: string }> {
  const fromEnvironment = process.env.DATABASE_URL?.trim();

  if (fromEnvironment) {
    return { url: fromEnvironment, source: "the environment" };
  }

  let contents: string;

  try {
    contents = await readFile(DEV_VARS, "utf8");
  } catch {
    throw new Error(
      "DATABASE_URL is not set and .dev.vars could not be read. Put the Neon branch's connection string in .dev.vars (see .dev.vars.example), or export DATABASE_URL.",
    );
  }

  for (const line of contents.split(/\r?\n/)) {
    const trimmed = line.trim();

    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const separator = trimmed.indexOf("=");

    if (separator < 1 || trimmed.slice(0, separator).trim() !== "DATABASE_URL") {
      continue;
    }

    const value = unquote(trimmed.slice(separator + 1).trim());

    if (value) {
      return { url: value, source: ".dev.vars" };
    }
  }

  throw new Error(
    "`.dev.vars` has no DATABASE_URL. Add the Neon branch's connection string, as shown in .dev.vars.example.",
  );
}

/** `.dev.vars` allows the value to be quoted, as `wrangler` does. */
function unquote(value: string): string {
  const doubleQuoted = value.startsWith('"') && value.endsWith('"');
  const singleQuoted = value.startsWith("'") && value.endsWith("'");
  return doubleQuoted || singleQuoted ? value.slice(1, -1) : value;
}
