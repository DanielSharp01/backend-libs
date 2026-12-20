import type { Server as HttpServer } from "node:http";
import type { Server as HttpsServer } from "node:https";

import { expectTypeOf } from "vitest";

import { router, type HttpContext, type RootRouter, type Router } from "../src/router";

interface AppContext extends HttpContext {
  services: { users: { find(id: string): Promise<{ id: string }> } };
}

const app = router<AppContext>({
  onError: (_error, _input, context) => {
    expectTypeOf(context).toEqualTypeOf<AppContext>();
    return context.res.send();
  },
});
expectTypeOf(app).toEqualTypeOf<RootRouter<{}, {}, AppContext>>();
expectTypeOf(app.compile()).toEqualTypeOf<void>();

const authenticated = app.use((input: {}) => ({ ...input, authenticated: true as const }));
expectTypeOf(authenticated).toEqualTypeOf<Router<{}, { authenticated: true }, AppContext>>();

authenticated.get("/users/:id", (line) =>
  line.pipe((input, context) => {
    expectTypeOf(input.authenticated).toEqualTypeOf<true>();
    expectTypeOf(context).toEqualTypeOf<AppContext>();
    expectTypeOf(context.req.route).toEqualTypeOf<AppContext["req"]["route"]>();
    expectTypeOf(context.res).toEqualTypeOf<AppContext["res"]>();
    return context.services.users.find(context.req.route?.params.id ?? "");
  }),
);

authenticated.post({ path: "/users", contentTypes: ["application/json", "multipart/form-data"] }, (line) =>
  line.pipe((input) => input.authenticated),
);

authenticated.route({ method: "OPTIONS", path: "/users", contentTypes: ["application/json"] }, (line) => line);
authenticated.post({ path: "/unrestricted" }, (line) => line);
authenticated.route({ method: "PUT", path: "/raw-file" }, (line) => line);

expectTypeOf(app.requestListener()).toBeFunction();
expectTypeOf(app.mount({ port: 0, http: { requestTimeout: 1_000 } })).toEqualTypeOf<
  Promise<HttpServer>
>();
expectTypeOf(app.mount({ port: 0, https: { key: "key", cert: "cert" } })).toEqualTypeOf<
  Promise<HttpsServer>
>();

// @ts-expect-error Route registration requires a builder.
app.get("/missing-builder");

// @ts-expect-error Router stages no longer expose Typeline.pipe directly.
app.pipe((input: {}) => input);

// @ts-expect-error Only the supported HTTP method union can be registered.
app.route({ method: "CONNECT", path: "/tunnel", contentTypes: ["application/json"] }, (line) => line);

// @ts-expect-error The error handler is bound when constructing the router.
app.requestListener({ onError: () => undefined });

// @ts-expect-error Mounting cannot replace the bound error handler.
app.mount({ port: 0, onError: () => undefined });
