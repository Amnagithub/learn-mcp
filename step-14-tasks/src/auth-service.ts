import { createAuth } from "./auth";

/**
 * Why auth runs in a Durable Object.
 *
 * Workers Free allows 10 ms of CPU per request. One sign-in costs about 140 ms:
 * Better Auth builds its routes and plugins on every request, and the password
 * hash (scrypt) is deliberately slow so that guessing is expensive. Only 24 ms
 * of that is the password; even a route that does nothing costs about 26 ms, so
 * there is no cheaper option left on the Worker itself.
 *
 * A Durable Object is a special Worker with 30 seconds of CPU per request on
 * the same free plan (Cloudflare's Durable Objects limits page). It gives the
 * sign-in the room it needs without weakening the password hash. The object
 * holds no state at all: step 11 is where Durable Objects do their real job,
 * per-user state. This one is only a CPU budget.
 *
 * The envelope below carries the browser's request in and the answer out. A
 * forwarded `Request` object would work too, but it would replace the URL, and
 * Better Auth builds every redirect and cookie from the URL it is handed.
 */
interface AuthForward {
  method: string;
  url: string;
  headers: [string, string][];
  body: string | null;
}

interface AuthAnswer {
  status: number;
  headers: [string, string][];
  body: string;
}

export class AuthService {
  constructor(
    private readonly _state: DurableObjectState,
    private readonly env: Env,
  ) {}

  async fetch(request: Request): Promise<Response> {
    const forwarded = (await request.json()) as AuthForward;

    const headers = new Headers();
    for (const [name, value] of forwarded.headers) {
      headers.append(name, value);
    }

    const answer = await createAuth(this.env).handler(
      new Request(forwarded.url, {
        method: forwarded.method,
        headers,
        body: forwarded.body ?? undefined,
        // A redirect is a fact to report back, never something to follow here.
        redirect: "manual",
      }),
    );

    return Response.json(await toAnswer(answer));
  }
}

/** Turns a Better Auth response into something JSON can carry. */
async function toAnswer(response: Response): Promise<AuthAnswer> {
  const headers: [string, string][] = [];
  for (const [name, value] of response.headers) {
    if (name.toLowerCase() !== "set-cookie") {
      headers.push([name, value]);
    }
  }

  // One response can set several cookies (the session and its cache marker).
  // Read them one by one: `Headers` would join them with a comma, which
  // browsers do not accept.
  const setCookies =
    (response.headers as Headers & { getSetCookie?: () => string[] })
      .getSetCookie?.() ?? [];
  for (const cookie of setCookies) {
    headers.push(["set-cookie", cookie]);
  }

  return { status: response.status, headers, body: await response.text() };
}

/**
 * Sends one request to the object and returns Better Auth's answer unchanged.
 *
 * Requests are spread across objects by client address, so one slow sign-in
 * cannot hold up everyone else's. Nothing is stored between requests, so any
 * object can serve any step of a flow: the OAuth request state is signed into
 * the query string, not kept in memory.
 */
export async function forwardAuth(
  env: Env,
  request: Request,
): Promise<Response> {
  const address = request.headers.get("cf-connecting-ip") ?? "unknown";
  const stub = env.AUTH_SERVICE.get(
    env.AUTH_SERVICE.idFromName(`auth:${address}`),
  );

  const body =
    request.method === "GET" || request.method === "HEAD"
      ? null
      : await request.text();

  // `host` and `content-length` describe the connection, not the request. The
  // new headers and body take over both roles.
  const headers = [...request.headers].filter(
    ([name]) =>
      name.toLowerCase() !== "host" && name.toLowerCase() !== "content-length",
  );

  const answer = await stub.fetch("https://auth.internal/forward", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      method: request.method,
      url: request.url,
      headers,
      body,
    } satisfies AuthForward),
  });

  if (!answer.ok) {
    // The object failed, not Better Auth. Say so plainly instead of passing on
    // an internal error page.
    return new Response(
      JSON.stringify({
        message: "The sign-in service is unavailable. Try again.",
      }),
      {
        status: 503,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
        },
      },
    );
  }

  const result = (await answer.json()) as AuthAnswer;
  return new Response(result.body, {
    status: result.status,
    headers: result.headers,
  });
}
