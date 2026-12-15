/**
 * Skills over MCP: the shared `monthly-sales-review` skill and the
 * `company-playbook` skill each company gets.
 *
 * The extension (`@modelcontextprotocol/server/ext/skills`) owns the wire
 * protocol: it answers `skills/list`, `skills/get`, the resource template at
 * `skill://` and the capability it advertises. This file owns the two
 * decisions the extension cannot make for us:
 *
 *   1. **Which skills the caller may see.** The shared skill is the same for
 *      everyone. The company playbook is built for the signed-in company, from
 *      the tenant the request already proved, so one company never receives
 *      another's words.
 *   2. **How long a client may cache them.** A list that changes per caller is
 *      private and is not cached (`ttlMs: 0`, `cacheScope: "private"`), so no
 *      shared cache can hand one company's playbook to another.
 *
 * The shared skill lives in `skills/monthly-sales-review/SKILL.md`, next to the
 * tools it describes, so a change to either can be reviewed in one diff. Vite
 * inlines the file into the bundle with `?raw`.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import {
  SkillsExtension,
  skillEntry,
  type Skill,
  type SkillSource,
} from "@modelcontextprotocol/server/ext/skills";
import sharedSkillMarkdown from "../skills/monthly-sales-review/SKILL.md?raw";
import { loadPlaybook, playbookSkillFiles } from "./playbook";
import { requireTenant } from "./tenant";

const BASE_URI = "skill://";
const SHARED_DIR = "monthly-sales-review";
const COMPANY_DIR = "company-playbook";
const MARKDOWN = "text/markdown";

/** The shared skill's files. One file today; a folder when it needs one. */
function sharedFiles(): Record<string, string> {
  return { "SKILL.md": sharedSkillMarkdown };
}

/**
 * The shared entry, built once per Worker copy.
 *
 * It holds no company data, so building it once is safe and saves hashing the
 * file on every request. A rejected promise is kept too: the file is in the
 * bundle, so a failure here is a bug that a retry cannot fix.
 */
let sharedEntry: Promise<Skill> | undefined;

function sharedSkill(): Promise<Skill> {
  sharedEntry ??= skillEntry(SHARED_DIR, sharedFiles(), { baseUri: BASE_URI });
  return sharedEntry;
}

/**
 * The company's skill, built from its saved settings.
 *
 * `requireTenant()` is what makes this per company: the tenant comes from the
 * verified token, and the read inside `loadPlaybook` runs with that company set
 * for its transaction, so row-level security answers for that company only.
 */
async function companySkill(): Promise<Skill> {
  const settings = await loadPlaybook(requireTenant());
  return skillEntry(COMPANY_DIR, playbookSkillFiles(settings), {
    baseUri: BASE_URI,
  });
}

/**
 * The same entry, or nothing when the database cannot answer.
 *
 * A database outage must not take the shared skill down with it: a client that
 * asks for skills at all should still receive the procedure that needs no
 * company data. The failure is logged, and the company skill is simply absent
 * until the database answers again.
 */
async function companySkillOrNothing(): Promise<Skill | null> {
  try {
    return await companySkill();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`[skills] company playbook unavailable: ${detail}`);
    return null;
  }
}

/** `skill://<dir>/<path>`, split, or null for anything else. */
function parseSkillUri(uri: string): { dir: string; path: string } | null {
  if (!uri.startsWith(BASE_URI)) return null;

  const rest = uri.slice(BASE_URI.length);
  const slash = rest.indexOf("/");

  if (slash <= 0) return null;

  const dir = rest.slice(0, slash);
  const path = rest.slice(slash + 1);

  // A path that could climb out of its folder is not a file this server
  // serves. The extension hands us the URI the client asked for, so it is
  // untrusted input like any other.
  if (path.length === 0 || path.split("/").includes("..")) return null;

  return { dir, path };
}

/** The files behind one skill URI, or null when that URI is not served. */
async function filesAt(uri: string): Promise<Record<string, string> | null> {
  const parsed = parseSkillUri(uri);

  if (!parsed) return null;

  if (parsed.dir === SHARED_DIR) {
    return sharedFiles();
  }

  if (parsed.dir === COMPANY_DIR) {
    return playbookSkillFiles(await loadPlaybook(requireTenant()));
  }

  return null;
}

/**
 * The source the extension reads.
 *
 * Every method receives the request context, and every method that needs the
 * caller reads it with `requireTenant()`. Nothing here takes a company id from
 * a URI: two companies ask for the same `skill://company-playbook/SKILL.md` and
 * each receives its own file.
 */
export function createSkillsSource(): SkillSource {
  return {
    async list() {
      const skills: Skill[] = [await sharedSkill()];
      const company = await companySkillOrNothing();

      if (company) {
        skills.push(company);
      }

      return { skills };
    },

    async get(uri) {
      const parsed = parseSkillUri(uri);

      // Only a SKILL.md names a skill; other files are read as resources.
      if (!parsed || parsed.path !== "SKILL.md") return undefined;

      if (parsed.dir === SHARED_DIR) {
        return sharedSkill();
      }

      if (parsed.dir === COMPANY_DIR) {
        return companySkill();
      }

      return undefined;
    },

    async read(uri) {
      const files = await filesAt(uri);

      if (!files) return undefined;

      const parsed = parseSkillUri(uri);

      // parseSkillUri already succeeded inside filesAt; the guard keeps the
      // type honest without a non-null assertion.
      if (!parsed) return undefined;

      const text = files[parsed.path];

      return text === undefined ? undefined : { text, mimeType: MARKDOWN };
    },

    async listResources() {
      const resources: Array<{
        uri: string;
        name: string;
        mimeType: string;
      }> = [
        {
          uri: `${BASE_URI}${SHARED_DIR}/SKILL.md`,
          name: "Monthly sales review (shared skill)",
          mimeType: MARKDOWN,
        },
      ];

      if (await companySkillOrNothing()) {
        resources.push({
          uri: `${BASE_URI}${COMPANY_DIR}/SKILL.md`,
          name: "Company playbook (this company's skill)",
          mimeType: MARKDOWN,
        });
      }

      return resources;
    },
  };
}

/**
 * Serves the skills on one server.
 *
 * Called from the per-request factory, so each request's server gets its own
 * extension bound to that request's tenant. The extension must attach before
 * the server connects, which is exactly where this runs.
 */
export function registerSkills(server: McpServer): void {
  const extension = new SkillsExtension({
    source: createSkillsSource(),
    // A caller-specific list is never shared: no cache, private scope.
    cacheHint: { ttlMs: 0, cacheScope: "private" },
    onWarning: (warning) =>
      console.warn(`[skills] ${warning.path}: ${warning.message}`),
  });

  extension.attach(server);
}
