import { OAuthError, SessionInvalidError, type OAuthProvider } from "@danielsharp/auth";
import { defaultErrorHandler, noContent, router, swagger, type HttpContext, type HttpMetadata } from "@danielsharp/typeline-http";
import { describe, expect, it, vi } from "vitest";

import { authentication, AuthenticationRequired, authErrors, bearerTokenScheme, cookieScheme, oauthCallback } from "../src";

const metadata = {
  securitySchemes: { session: { scheme: "cookie", cookieName: "session" } },
} satisfies HttpMetadata;
const context = {} as HttpContext;

describe("authentication", () => {
  it("verifies provided credentials for required authentication", async () => {
    const read = vi.fn(() => "session-id");
    const verify = vi.fn(async (sessionId: string) => ({ userId: `user:${sessionId}` }));
    const middleware = authentication({
      scheme: { metadata, read },
      sessionProvider: { verify },
    }).required();

    await expect(middleware.mw({ retained: true }, context)).resolves.toEqual({
      retained: true,
      auth: { userId: "user:session-id" },
    });
    expect(verify).toHaveBeenCalledWith("session-id");
    expect(middleware.metadata).toMatchObject({ ...metadata, optionalSecurity: false });
  });

  it("rejects missing required credentials without calling verify", async () => {
    const verify = vi.fn();
    const middleware = authentication({
      scheme: { metadata, read: () => undefined },
      sessionProvider: { verify },
    }).required();

    await expect(middleware.mw({}, context)).rejects.toBeInstanceOf(AuthenticationRequired);
    expect(verify).not.toHaveBeenCalled();
  });

  it("adds explicit undefined for missing optional credentials", async () => {
    const verify = vi.fn();
    const middleware = authentication({
      scheme: { metadata, read: () => undefined },
      sessionProvider: { verify },
    }).optional();

    const result = await middleware.mw({ retained: true }, context);

    expect(result).toEqual({ retained: true, auth: undefined });
    expect(Object.hasOwn(result, "auth")).toBe(true);
    expect(verify).not.toHaveBeenCalled();
    expect(middleware.metadata).toMatchObject({ ...metadata, optionalSecurity: true });
  });

  it("verifies provided optional credentials and preserves provider failures", async () => {
    const invalid = new SessionInvalidError();
    const verify = vi.fn().mockRejectedValue(invalid);
    const middleware = authentication({
      scheme: { metadata, read: () => "expired-session" },
      sessionProvider: { verify },
    }).optional();

    await expect(middleware.mw({}, context)).rejects.toBe(invalid);
  });

  it("renews a sliding session and sets the credential with its new expiry", async () => {
    const renewed = { sessionId: "session-id", expiresAt: new Date("2026-01-08T00:00:00.000Z") };
    const set = vi.fn();
    const renew = vi.fn(async () => renewed);
    const middleware = authentication({
      scheme: { metadata, read: () => "session-id", set },
      sessionProvider: { verify: async () => ({ userId: "user-1" }), renew },
      sliding: true,
    }).required();

    await expect(middleware.mw({}, context)).resolves.toEqual({ auth: { userId: "user-1" } });
    expect(renew).toHaveBeenCalledWith("session-id");
    expect(set).toHaveBeenCalledWith(renewed, context);
  });

  it("leaves the credential alone without sliding", async () => {
    const set = vi.fn();
    const renew = vi.fn();
    const middleware = authentication({
      scheme: { metadata, read: () => "session-id", set },
      sessionProvider: { verify: async () => ({ userId: "user-1" }), renew },
    }).optional();

    await middleware.mw({}, context);

    expect(renew).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it("renews nothing when verification fails", async () => {
    const set = vi.fn();
    const renew = vi.fn();
    const middleware = authentication({
      scheme: { metadata, read: () => "expired-session", set },
      sessionProvider: { verify: vi.fn().mockRejectedValue(new SessionInvalidError()), renew },
      sliding: true,
    }).required();

    await expect(middleware.mw({}, context)).rejects.toBeInstanceOf(SessionInvalidError);
    expect(renew).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });
});

it("documents and returns the failures of each auth mode", async () => {
  const app = router({ onError: defaultErrorHandler(authErrors) });
  const api = app.use({ metadata: { openApi: true } });
  const sessionProvider = {
    verify() {
      throw new SessionInvalidError();
    },
  };
  const bearer = authentication({ scheme: bearerTokenScheme("access"), sessionProvider });
  const cookie = authentication({ scheme: cookieScheme("session"), sessionProvider });
  const provider = {
    getAuthorizationUrl: vi.fn(),
    async getIdentity() {
      throw new OAuthError(new Error("private provider failure"));
    },
  } satisfies OAuthProvider<unknown>;
  const callbackOptions = { provider, redirectUri: "https://example.test/callback" };
  api.get("/required", (line) => line.pipe(bearer.required()).pipe(noContent().send()));
  api.get("/optional", (line) => line.pipe(bearer.optional()).pipe(noContent().describe("Session checked").send()));
  api.get("/cookies", (line) => line.pipe(cookie.optional()).pipe(noContent().send()));
  api.get("/callback", (line) =>
    line.pipe(() => ({ pkce: { codeVerifier: "verifier" } })).pipe(oauthCallback(callbackOptions)),
  );
  api.get("/redirect", (line) =>
    line
      .pipe(() => ({ pkce: { codeVerifier: "verifier" } }))
      .pipe(oauthCallback({ ...callbackOptions, onError: { redirect: "/login" } })),
  );

  const { document, warnings } = swagger(app, { info: { title: "Auth API", version: "1" } });
  expect(warnings.filter(({ code }) => code === "unregistered-http-error")).toEqual([]);
  const documentedResponse = (path: string, status: number) => document.paths?.[path]?.get?.responses?.[status];
  const schemaFor = (key: string) => ({ properties: { key: { const: key } } });
  expect(documentedResponse("/required", 401)).toMatchObject({
    content: { "application/json": {
      schema: { oneOf: [schemaFor("authentication-required"), schemaFor("invalid-session")] },
    } },
  });
  expect(documentedResponse("/optional", 401)).toHaveProperty(
    "content.application/json.schema.properties.key.const",
    "invalid-session",
  );
  expect(documentedResponse("/optional", 400)).toHaveProperty(
    "content.application/json.schema.properties.key.const",
    "malformed-bearer-header",
  );
  expect(documentedResponse("/cookies", 400)).toHaveProperty(
    "content.application/json.schema.properties.key.const",
    "invalid-request",
  );
  expect(documentedResponse("/callback", 401)).toMatchObject({
    content: { "application/json": {
      schema: { oneOf: [schemaFor("oauth-denied"), schemaFor("oauth-error")] },
    } },
  });
  expect(Object.keys(document.paths?.["/redirect"]?.get?.responses ?? {})).toEqual(["302", "400"]);
  expect(documentedResponse("/redirect", 302)).toHaveProperty("headers.Location.schema.format", "uri-reference");
  expect(documentedResponse("/optional", 204)).toEqual({ description: "Session checked" });

  app.compile();
  const server = await app.mount({ port: 0, hostname: "127.0.0.1" });
  try {
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("Expected a TCP server address");
    const base = `http://127.0.0.1:${address.port}`;
    const cases = [
      ["/required", {}, 401, "authentication-required", {}],
      ["/optional", { authorization: "Bearer expired" }, 401, "invalid-session", {}],
      ["/optional", { authorization: "Basic not-a-bearer-token" }, 400, "malformed-bearer-header", { header: "authorization" }],
      ["/cookies", { cookie: "malformed" }, 400, "invalid-request", {
        source: "cookies",
        issues: [{ path: [], code: "invalid_cookie" }],
      }],
      ["/callback?error=access_denied", {}, 401, "oauth-denied", {}],
      ["/callback?code=bad&state=state", {}, 401, "oauth-error", {}],
    ] as const;
    for (const [path, headers, statusCode, key, fields] of cases) {
      const response = await fetch(`${base}${path}`, { headers });
      expect(response.status).toBe(statusCode);
      expect(await response.json()).toEqual({
        error: statusCode === 400 ? "BadRequest" : "Unauthorized",
        statusCode,
        key,
        ...fields,
      });
    }
    const anonymous = await fetch(`${base}/optional`);
    expect(anonymous.status).toBe(204);
    const redirect = await fetch(`${base}/redirect?error=access_denied`, { redirect: "manual" });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("/login?error=oauth_denied");
  } finally {
    await server[Symbol.asyncDispose]();
  }
});
