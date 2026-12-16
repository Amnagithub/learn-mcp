/**
 * The two small HTML pages the OAuth flow needs.
 *
 * A connector's sign-in happens in a browser, so the server has to render
 * something. These are plain HTML and a few lines of JavaScript: no React, no
 * build step and no third-party script. The pages never interpolate the
 * request's query string into HTML. Each script reads `location.search` at run
 * time and writes text with `textContent`, so a crafted parameter cannot inject
 * markup.
 *
 * Where the pages sit in the flow:
 *
 * 1. The client sends the user to `GET /api/auth/oauth2/authorize`.
 * 2. Better Auth redirects to `/sign-in` with the signed authorize query.
 * 3. The page signs the user in (or up) and sends that query along with the
 *    password. Better Auth then finishes the authorize request itself and
 *    answers with the next URL to visit.
 * 4. On a first connection that URL is `/consent`, then the client's own
 *    redirect URI with the authorization code.
 */

/** The look, in one place. Inline styles keep the CSP to two directives. */
const STYLE = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
    background: #f6f6f4; color: #1c1c1a; padding: 24px;
  }
  main { width: min(26rem, 100%); background: #fff; border: 1px solid #dcdcd6;
    border-radius: 12px; padding: 28px; }
  h1 { font-size: 1.25rem; margin: 0 0 8px; }
  p { margin: 0 0 16px; }
  .muted { color: #5b5b55; font-size: 0.9rem; }
  label { display: block; font-size: 0.9rem; margin-bottom: 14px; color: #3d3d38; }
  input { display: block; width: 100%; margin-top: 6px; padding: 9px 10px;
    font: inherit; border: 1px solid #c9c9c1; border-radius: 8px; background: #fff; color: inherit; }
  button { font: inherit; padding: 10px 16px; border-radius: 8px; border: 1px solid #1c1c1a;
    background: #1c1c1a; color: #fff; cursor: pointer; }
  button:disabled { opacity: 0.6; cursor: progress; }
  button.secondary { background: transparent; color: inherit; border-color: #c9c9c1; }
  button.link { border: 0; background: none; color: #1a5fb4; padding: 0; text-decoration: underline; }
  .row { display: flex; gap: 10px; margin: 20px 0 0; }
  ul { margin: 0 0 16px; padding-left: 1.2rem; }
  li { margin-bottom: 6px; }
  .error { color: #a51d1d; min-height: 1.5em; font-size: 0.9rem; }
  @media (prefers-color-scheme: dark) {
    body { background: #131313; color: #ededed; }
    main { background: #1c1c1c; border-color: #333; }
    .muted, label { color: #b4b4ad; }
    input { background: #121212; border-color: #3a3a3a; color: #ededed; }
    button { background: #ededed; color: #131313; border-color: #ededed; }
    button.secondary { background: transparent; color: #ededed; border-color: #3a3a3a; }
    button.link { color: #8ab4f8; }
    .error { color: #f08c8c; }
  }
`;

export function page(
  title: string,
  body: string,
  script: string,
): Response {
  const html = [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title}</title>`,
    `<style>${STYLE}</style>`,
    "</head>",
    "<body>",
    `<main>${body}</main>`,
    `<script>${script}</script>`,
    "</body>",
    "</html>",
  ].join("\n");

  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // A sign-in page must never be cached or framed by another site.
      "cache-control": "no-store",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      "x-frame-options": "DENY",
      // The query string carries the client's redirect URI. Do not leak it.
      "referrer-policy": "no-referrer",
    },
  });
}

/**
 * `/sign-in`: one form that signs in or, with one click, creates an account.
 *
 * After either, the page finishes the MCP client's authorize request. Without
 * that call the user would have a session but the connector would still be
 * unlinked, and the client would show the same sign-in page again.
 *
 * The page also has to say where it is. A person who opens it on its own gets a
 * session that connects nothing, and a person who presses "Create an account"
 * twice is told the email already exists. Both once looked like failures, so the
 * page now names the server to add and turns an existing email into an
 * instruction to sign in.
 */
export function signInPage(): Response {
  return page(
    "Sign in to Stockroom Inventory",
    [
      "<h1>Sign in to Stockroom Inventory</h1>",
      '<p class="muted" id="lead">Sign in so Claude or ChatGPT can read your company\'s inventory data.</p>',
      '<p class="muted" id="hint" hidden></p>',
      '<form id="form" novalidate>',
      '  <label>Email<input id="email" type="email" autocomplete="username" required></label>',
      '  <label>Password<input id="password" type="password" autocomplete="current-password" minlength="8" required></label>',
      '  <label id="name-row" hidden>Your name<input id="name" type="text" autocomplete="name"></label>',
      '  <button id="submit" type="submit">Sign in</button>',
      "</form>",
      '<p id="message" class="error" role="status" aria-live="polite"></p>',
      '<div id="signed-in" hidden>',
      '  <p id="signed-in-as"></p>',
      '  <p class="muted" id="after-sign-in"></p>',
      '  <button id="continue" type="button">Continue to connect</button>',
      '  <div class="row">',
      '    <button id="sign-out" type="button" class="secondary">Not you? Sign out</button>',
      "  </div>",
      "</div>",
      '<p class="muted" id="toggle-row">New here? <button id="toggle" type="button" class="link">Create an account</button></p>',
    ].join("\n"),
    `
const form = document.getElementById("form");
const message = document.getElementById("message");
const nameRow = document.getElementById("name-row");
const submit = document.getElementById("submit");
const toggle = document.getElementById("toggle");
const toggleRow = document.getElementById("toggle-row");
const lead = document.getElementById("lead");
const hint = document.getElementById("hint");
const signedIn = document.getElementById("signed-in");
const signedInAs = document.getElementById("signed-in-as");
const afterSignIn = document.getElementById("after-sign-in");
const continueButton = document.getElementById("continue");
const emailInput = document.getElementById("email");
const passwordInput = document.getElementById("password");
const nameInput = document.getElementById("name");

// The server to add in the AI app. Shown by name rather than hidden, because
// this page is usually the first place a learner sees it.
const serverUrl = location.origin + "/mcp";

// A client's authorize request puts its signed query here. Without it, this page
// can only create a session; it cannot connect an app, so say so up front.
const hasOauthQuery = location.search.length > 1;
if (!hasOauthQuery) {
  hint.hidden = false;
  hint.textContent =
    "To connect an app, add " + serverUrl + " as a custom server in Claude or ChatGPT. " +
    "The app opens this page for you and connects the account automatically. " +
    "Signing in here on its own only creates the account.";
}

let mode = "sign-in";

/** Swaps the form for what to do next, once we know who is signed in. */
function showSignedIn(email) {
  form.hidden = true;
  toggleRow.hidden = true;
  lead.hidden = true;
  hint.hidden = true;
  message.textContent = "";
  signedInAs.textContent = "Signed in as " + email + ".";
  signedIn.hidden = false;

  if (hasOauthQuery) {
    afterSignIn.textContent = "Press Continue to connect this account to your AI app.";
    continueButton.hidden = false;
  } else {
    afterSignIn.textContent =
      "Now open Claude or ChatGPT and add " + serverUrl + " as a custom server. " +
      "The app will bring you back here and connect this account.";
    continueButton.hidden = true;
  }
}

// An existing session is the normal case for a second attempt, so check first
// instead of showing a form that will only end in "already exists".
fetch("/api/auth/get-session", { credentials: "same-origin" })
  .then((response) => (response.ok ? response.json() : null))
  .then((data) => {
    if (data && data.user && data.user.email) {
      showSignedIn(data.user.email);
    }
  })
  .catch(() => {});

// Replaying the signed query is how a signed-in visitor reaches the consent
// page: the authorize route sees the session and skips the sign-in page.
continueButton.addEventListener("click", () => {
  location.assign("/api/auth/oauth2/authorize?" + location.search.slice(1));
});

// A shared laptop or a second attempt can leave the wrong account signed in.
// Without a way out, the form would stay hidden and the person would be stuck.
document.getElementById("sign-out").addEventListener("click", async () => {
  await fetch("/api/auth/sign-out", {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "same-origin",
    body: "{}",
  }).catch(() => {});
  location.reload();
});

function setMode(next) {
  mode = next;
  const signingUp = mode === "sign-up";
  nameRow.hidden = !signingUp;
  passwordInput.autocomplete = signingUp ? "new-password" : "current-password";
  submit.textContent = signingUp ? "Create account" : "Sign in";
  toggle.textContent = signingUp ? "I already have an account" : "Create an account";
  message.textContent = "";
}

toggle.addEventListener("click", () => {
  setMode(mode === "sign-in" ? "sign-up" : "sign-in");
});

async function postJSON(path, body) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.message || (data.error && data.error.message) || "That did not work. Try again.");
  }
  return data;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  message.textContent = "";
  submit.disabled = true;

  // The client's authorize request is signed into this page's query string.
  // Sending it back with the password is what lets Better Auth finish that
  // request in the same call; it answers with the next URL to visit.
  const oauthQuery = location.search.slice(1);

  try {
    const email = emailInput.value.trim();
    const password = passwordInput.value;
    const name = nameInput.value.trim();

    const body = mode === "sign-up"
      ? { email, password, name: name || email.split("@")[0] }
      : { email, password };

    if (oauthQuery) {
      body.oauth_query = oauthQuery;
    }

    const data = await postJSON(
      mode === "sign-up" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email",
      body,
    );

    // The consent page, or the client's own redirect URI with the code. Without
    // this step the person would have a session but the connector would stay
    // unlinked, and the client would show this page again.
    if (data.url) {
      location.assign(data.url);
      return;
    }

    // No client behind this visit, so there is nothing to redirect to. Show
    // what to do next instead of a message that reads like a failure.
    showSignedIn(email);
  } catch (error) {
    const text = String((error && error.message) || "That did not work. Try again.");

    // Better Auth says "User already exists" on a second sign-up. That is not a
    // failure to fix: the person has an account, and signing in is the way on.
    if (/already exists|USER_ALREADY_EXISTS/i.test(text)) {
      setMode("sign-in");
      emailInput.value = emailInput.value.trim();
      message.textContent =
        "That email already has an account here. Enter its password and press Sign in.";
    } else {
      message.textContent = text;
    }
  } finally {
    submit.disabled = false;
  }
});
`,
  );
}

/**
 * `/consent`: what the client asks for, and a decision.
 *
 * Better Auth remembers a granted consent, so this page appears the first time
 * a client connects, or when it asks for more than it was granted.
 */
export function consentPage(): Response {
  return page(
    "Connect to Stockroom Inventory",
    [
      "<h1>Connect an app to Stockroom Inventory</h1>",
      '<p><strong id="client">This app</strong> is asking to use your account.</p>',
      '<p class="muted">Signed in as <span id="account">your account</span>.</p>',
      "<ul id=\"scopes\"></ul>",
      '<div class="row">',
      '  <button id="allow" type="button">Allow</button>',
      '  <button id="deny" type="button" class="secondary">Cancel</button>',
      "</div>",
      '<p id="message" class="error" role="status" aria-live="polite"></p>',
    ].join("\n"),
    `
const query = location.search.slice(1);
const params = new URLSearchParams(query);
const clientId = params.get("client_id") || "";
const scopes = (params.get("scope") || "").split(/\\s+/).filter(Boolean);

// Friendly words for the scopes this server can grant. An unknown scope is
// shown as it is rather than hidden, so the user always sees the full ask.
const LABELS = {
  openid: "Confirm who you are",
  profile: "Read your name",
  email: "Read your email address",
  offline_access: "Stay connected while you are away",
};

// A Client ID Metadata Document is a URL, so its host is the best name we have
// before fetching anything. Use textContent, never innerHTML.
let clientName = clientId;
try { clientName = new URL(clientId).host || clientId; } catch {}
document.getElementById("client").textContent = clientName || "This app";

const list = document.getElementById("scopes");
for (const scope of scopes.length ? scopes : ["Read your inventory data"]) {
  const item = document.createElement("li");
  item.textContent = LABELS[scope] || scope;
  list.append(item);
}

fetch("/api/auth/get-session", { credentials: "same-origin" })
  .then((response) => (response.ok ? response.json() : null))
  .then((session) => {
    if (session && session.user && session.user.email) {
      document.getElementById("account").textContent = session.user.email;
    }
  })
  .catch(() => {});

const message = document.getElementById("message");

async function decide(accept) {
  message.textContent = "";
  try {
    const response = await fetch("/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ accept, oauth_query: query }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.message || "That did not work. Close this tab and try again.");
    }
    if (data.url) {
      location.assign(data.url);
      return;
    }
    message.textContent = "Nothing to redirect to. Close this tab and try again.";
  } catch (error) {
    message.textContent = error.message;
  }
}

document.getElementById("allow").addEventListener("click", () => decide(true));
document.getElementById("deny").addEventListener("click", () => decide(false));
`,
  );
}
