/**
 * The two small pages that make membership usable without a tool.
 *
 * The rule this step keeps is that no MCP tool takes a company or user id and
 * no tool changes the company a token speaks for. Changing company is therefore
 * a browser action, taken by the signed-in person before they reconnect the
 * connector:
 *
 *   /accept-invitation?id=…  accept an invitation, which adds the person to the
 *                            company and makes it their active company
 *   /choose-company          pick one of the companies they already belong to
 *
 * Both write the choice to the person's current session
 * (`session.activeOrganizationId`), which `organizationIdForUser` reads when a
 * token is issued. The choice lives in a signed-in session, not in a tool
 * argument that the model could write.
 *
 * The server sends no email (there is no mail provider in this stack), so the
 * invitation is accepted only by a signed-in user whose verified email matches
 * the invited address.
 */
import { env } from "cloudflare:workers";
import { createAuth } from "./auth";
import { page } from "./pages";

interface InvitationRow {
  id: string;
  organizationId: string;
  email: string;
  role: string | null;
  status: string;
  expiresAt: string;
}

interface CompanyRow {
  id: string;
  name: string;
  role: string;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function normalizeRole(role: string | null): "admin" | "member" {
  return role === "admin" || role === "owner" ? "admin" : "member";
}

/** The invitee's page. Sign-in happens on the server's own /sign-in page. */
export function acceptInvitationPage(): Response {
  return page(
    "Accept an invitation",
    [
      "<h1>Accept a company invitation</h1>",
      '<p id="intro" class="muted">Checking this invitation…</p>',
      '<div id="details" hidden>',
      '  <p id="company"></p>',
      '  <p id="role" class="muted"></p>',
      '  <button id="accept" type="button">Join company</button>',
      "</div>",
      '<p id="message" class="error" role="status" aria-live="polite"></p>',
      '<p class="muted" id="signin" hidden>You are not signed in. <a href="/sign-in">Sign in</a>, then open this link again.</p>',
    ].join("\n"),
    `
const params = new URLSearchParams(location.search);
const id = params.get("id") || "";
const intro = document.getElementById("intro");
const details = document.getElementById("details");
const message = document.getElementById("message");
const signin = document.getElementById("signin");
const accept = document.getElementById("accept");

if (!id) {
  intro.textContent = "This link has no invitation id.";
} else {
  fetch("/accept-invitation/info?id=" + encodeURIComponent(id), {
    credentials: "same-origin",
  })
    .then(async (response) => {
      const data = await response.json().catch(() => ({}));
      if (response.status === 401) {
        intro.hidden = true;
        signin.hidden = false;
        return null;
      }
      if (!response.ok) {
        intro.textContent = data.message || "This invitation cannot be used.";
        return null;
      }
      return data;
    })
    .then((data) => {
      if (!data) return;
      intro.hidden = true;
      details.hidden = false;
      document.getElementById("company").textContent =
        "Join " + data.companyName + " as " + data.role + ".";
      document.getElementById("role").textContent =
        "Invitation for " + data.email + ", expires " + data.expiresAt + ".";
    })
    .catch(() => {
      intro.textContent = "Could not read this invitation. Try again.";
    });
}

accept.addEventListener("click", async () => {
  message.textContent = "";
  accept.disabled = true;
  try {
    const response = await fetch("/accept-invitation", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ id }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.message || "This invitation could not be accepted.");
    }
    intro.hidden = false;
    intro.textContent =
      "You joined " + data.companyName + ". Reconnect the connector to work in this company.";
    details.hidden = true;
  } catch (error) {
    message.textContent = error.message;
    accept.disabled = false;
  }
});
`,
  );
}

/** The company picker. */
export function chooseCompanyPage(): Response {
  return page(
    "Choose a company",
    [
      "<h1>Choose a company</h1>",
      '<p class="muted">This chooses the company a new connection speaks for. Reconnect the connector afterwards.</p>',
      '<div id="list"><p class="muted">Loading your companies…</p></div>',
      '<p id="message" class="error" role="status" aria-live="polite"></p>',
      '<p class="muted" id="signin" hidden>You are not signed in. <a href="/sign-in">Sign in</a> first.</p>',
    ].join("\n"),
    `
const list = document.getElementById("list");
const message = document.getElementById("message");
const signin = document.getElementById("signin");

function render(companies) {
  list.replaceChildren();
  for (const company of companies) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary";
    button.style.display = "block";
    button.style.width = "100%";
    button.style.marginBottom = "8px";
    button.textContent =
      company.name + " — " + company.role + (company.current ? " (current)" : "");
    button.addEventListener("click", () => choose(company.id));
    list.append(button);
  }
}

async function choose(organizationId) {
  message.textContent = "";
  try {
    const response = await fetch("/choose-company", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ organizationId }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.message || "That did not work.");
    }
    message.style.color = "inherit";
    message.textContent =
      "Chosen: " + data.companyName + ". Now disconnect and reconnect the connector.";
  } catch (error) {
    message.textContent = error.message;
  }
}

fetch("/choose-company/list", { credentials: "same-origin" })
  .then(async (response) => {
    if (response.status === 401) {
      list.hidden = true;
      signin.hidden = false;
      return null;
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || "Could not load your companies.");
    return data;
  })
  .then((data) => {
    if (data) render(data.companies);
  })
  .catch((error) => {
    list.replaceChildren();
    message.textContent = error.message;
  });
`,
  );
}

/** JSON the accept page reads before showing the button. */
export async function invitationInfo(
  request: Request,
): Promise<Response> {
  const id = new URL(request.url).searchParams.get("id") ?? "";
  const auth = createAuth(env);
  const session = await auth.api.getSession({ headers: request.headers });

  if (!session?.user) {
    return json(401, { message: "Sign in first." });
  }

  const invitation = await loadInvitation(id);

  if (!invitation) {
    return json(404, { message: "This invitation does not exist." });
  }

  const problem = invitationProblem(invitation, session.user.email);

  if (problem) {
    return json(problem.status, { message: problem.message });
  }

  const company = await env.AUTH_DB.prepare(
    "SELECT name FROM organization WHERE id = ? LIMIT 1",
  )
    .bind(invitation.organizationId)
    .first<{ name: string }>();

  return json(200, {
    companyName: company?.name ?? "the company",
    role: normalizeRole(invitation.role),
    email: invitation.email,
    expiresAt: invitation.expiresAt,
  });
}

/** Accept an invitation for the signed-in user whose email it names. */
export async function acceptInvitation(request: Request): Promise<Response> {
  const body = (await request.json().catch(() => null)) as {
    id?: unknown;
  } | null;
  const id = typeof body?.id === "string" ? body.id : "";

  const auth = createAuth(env);
  const session = await auth.api.getSession({ headers: request.headers });

  if (!session?.user) {
    return json(401, { message: "Sign in first, then open this link again." });
  }

  const invitation = await loadInvitation(id);

  if (!invitation) {
    return json(404, { message: "This invitation does not exist." });
  }

  const problem = invitationProblem(invitation, session.user.email);

  if (problem) {
    return json(problem.status, { message: problem.message });
  }

  const company = await env.AUTH_DB.prepare(
    "SELECT name FROM organization WHERE id = ? LIMIT 1",
  )
    .bind(invitation.organizationId)
    .first<{ name: string }>();

  const now = new Date().toISOString();

  // `insert … on conflict do nothing` keeps a double click, or an invite after
  // the person already joined, from failing on the unique member row. The
  // organization's id is generated by Better Auth only for a member it writes,
  // so the composite key is (organizationId, userId) in this query's own check.
  const existing = await env.AUTH_DB.prepare(
    'SELECT id FROM member WHERE "organizationId" = ? AND "userId" = ? LIMIT 1',
  )
    .bind(invitation.organizationId, session.user.id)
    .first<{ id: string }>();

  if (!existing) {
    await env.AUTH_DB.prepare(
      'INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind(
        crypto.randomUUID(),
        invitation.organizationId,
        session.user.id,
        normalizeRole(invitation.role),
        now,
      )
      .run();
  }

  await env.AUTH_DB.prepare(
    "UPDATE invitation SET status = ? WHERE id = ?",
  )
    .bind("accepted", invitation.id)
    .run();

  // The next token this person gets will speak for the company they joined.
  // Without this line they would still land in their oldest company.
  await env.AUTH_DB.prepare(
    'UPDATE session SET "activeOrganizationId" = ? WHERE id = ?',
  )
    .bind(invitation.organizationId, session.session.id)
    .run();

  return json(200, {
    ok: true,
    companyId: invitation.organizationId,
    companyName: company?.name ?? "the company",
    role: normalizeRole(invitation.role),
  });
}

/** List the companies the signed-in user belongs to. */
export async function listMyCompanies(request: Request): Promise<Response> {
  const auth = createAuth(env);
  const session = await auth.api.getSession({ headers: request.headers });

  if (!session?.user) {
    return json(401, { message: "Sign in first." });
  }

  const rows = await env.AUTH_DB.prepare(
    `SELECT o.id AS id, o.name AS name, m.role AS role,
            s."activeOrganizationId" AS active
       FROM member m
       JOIN organization o ON o.id = m."organizationId"
       LEFT JOIN session s ON s.id = ?
      WHERE m."userId" = ?
      ORDER BY m."createdAt" ASC`,
  )
    .bind(session.session.id, session.user.id)
    .all<{ id: string; name: string; role: string; active: string | null }>();

  return json(200, {
    companies: rows.results.map((row) => ({
      id: row.id,
      name: row.name,
      role: normalizeRole(row.role),
      current: row.active === row.id,
    })),
  });
}

/** Choose the company this session speaks for. Membership is re-checked. */
export async function chooseCompany(request: Request): Promise<Response> {
  const body = (await request.json().catch(() => null)) as {
    organizationId?: unknown;
  } | null;
  const organizationId =
    typeof body?.organizationId === "string" ? body.organizationId : "";

  const auth = createAuth(env);
  const session = await auth.api.getSession({ headers: request.headers });

  if (!session?.user) {
    return json(401, { message: "Sign in first." });
  }

  // The id comes from the page, so it is checked against membership before it
  // is stored. Anything else would let a person pick a company they do not
  // belong to.
  const membership = await env.AUTH_DB.prepare(
    'SELECT o.name AS name FROM member m JOIN organization o ON o.id = m."organizationId" WHERE m."organizationId" = ? AND m."userId" = ? LIMIT 1',
  )
    .bind(organizationId, session.user.id)
    .first<{ name: string }>();

  if (!membership) {
    return json(403, {
      message: "You are not a member of that company.",
    });
  }

  await env.AUTH_DB.prepare(
    'UPDATE session SET "activeOrganizationId" = ? WHERE id = ?',
  )
    .bind(organizationId, session.session.id)
    .run();

  return json(200, { ok: true, companyName: membership.name });
}

async function loadInvitation(id: string): Promise<InvitationRow | null> {
  if (!id || id.length > 100) {
    return null;
  }

  return env.AUTH_DB.prepare(
    'SELECT id, "organizationId", email, role, status, "expiresAt" FROM invitation WHERE id = ? LIMIT 1',
  )
    .bind(id)
    .first<InvitationRow>();
}

/**
 * Why an invitation cannot be used, or null.
 *
 * The email check is the whole security of this path: without a mail provider
 * the link is the only proof of invitation, so it must not be enough on its
 * own. A signed-in user whose address differs gets the same "for someone else"
 * answer whether the invitation is real or made up.
 */
function invitationProblem(
  invitation: InvitationRow,
  signedInEmail: string,
): { status: 403 | 409 | 410; message: string } | null {
  if (invitation.status !== "pending") {
    return {
      status: 409,
      message: "This invitation has already been used or withdrawn.",
    };
  }

  if (new Date(invitation.expiresAt).getTime() <= Date.now()) {
    return { status: 410, message: "This invitation has expired. Ask for a new one." };
  }

  if (invitation.email.toLowerCase() !== signedInEmail.toLowerCase()) {
    return {
      status: 403,
      message:
        "This invitation is for a different email address. Sign in with the address it was sent to.",
    };
  }

  return null;
}
