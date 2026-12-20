import { describe, expect, it } from "vitest";
import { z } from "zod";

import { registerSchema, unregisterSchema, validate } from "@hyperjump/json-schema/openapi-3-1";
import { tapInput } from "@danielsharp/typeline";
import { zodReferences } from "@danielsharp/zod";

import { httpError, swaggerErrors } from "../src/documented-error";
import { NotFound } from "../src/http-error";
import type { HttpMetadata } from "../src/metadata";
import { setRequestDefaults } from "../src/request";
import { jsonResponse, noContent, redirectResponse } from "../src/respond";
import { defaultErrorHandler, router } from "../src/router";
import { swagger } from "../src/swagger";
import { throwIfNotFound } from "../src/throw-if-not-found";
import {
  validateBody,
  validateCookies,
  validateFile,
  validateHeaders,
  validateMultipart,
  validateParams,
  validateQuery,
  validateUrlEncoded,
} from "../src/validate";

const info = { title: "Test API", version: "1.0.0" };

function securityMetadata(
  securitySchemes: NonNullable<HttpMetadata["securitySchemes"]>,
  optionalSecurity = false,
) {
  return { metadata: { securitySchemes, optionalSecurity } satisfies HttpMetadata };
}

describe("Swagger", () => {
  it("builds directly from registered lines without compiling or mutating the router", () => {
    const app = router();
    app.get("/visible", (line) => line.pipe({ metadata: { openApi: true } }));
    app.get("/hidden", (line) => line.pipe({ metadata: { openApi: false } }));

    const result = swagger(app, { info });

    expect(Object.keys(result.document.paths ?? {})).toEqual(["/visible"]);
    expect(result.warnings).toEqual([]);
    expect(() => app.get("/later", (line) => line)).not.toThrow();
  });

  it("inherits OpenAPI metadata through later router middleware", () => {
    const app = router();
    const api = app
      .scope("/api")
      .use({ metadata: { openApi: true } })
      .use(tapInput(() => undefined));

    api.get("/users", (line) => line);

    expect(Object.keys(swagger(app, { info }).document.paths ?? {})).toEqual(["/api/users"]);
  });

  it("projects selected security scheme alternatives into components and operations", async () => {
    const securitySchemes = {
      basicAuth: { scheme: "basic", description: "Account credentials" },
      bearerAuth: { scheme: "bearer", bearerFormat: "JWT", description: "Access token" },
      cookieAuth: { scheme: "cookie", cookieName: "session", description: "Session cookie" },
      queryKey: { scheme: "apiKey", in: "query", name: "api_key", description: "Query key" },
      headerKey: { scheme: "apiKey", in: "headers", name: "X-API-Key", description: "Header key" },
    } satisfies NonNullable<HttpMetadata["securitySchemes"]>;
    const app = router();
    const api = app.scope("/api").use({ metadata: { openApi: true } });
    api.use(securityMetadata(securitySchemes)).get("/protected", (line) => line);

    const document = swagger(app, { info }).document;

    expect(document.components?.securitySchemes).toEqual({
      basicAuth: { type: "http", scheme: "basic", description: "Account credentials" },
      bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT", description: "Access token" },
      cookieAuth: { type: "apiKey", in: "cookie", name: "session", description: "Session cookie" },
      queryKey: { type: "apiKey", in: "query", name: "api_key", description: "Query key" },
      headerKey: { type: "apiKey", in: "header", name: "X-API-Key", description: "Header key" },
    });
    expect(document.paths?.["/api/protected"]?.get?.security).toEqual([
      { basicAuth: [] },
      { bearerAuth: [] },
      { cookieAuth: [] },
      { queryKey: [] },
      { headerKey: [] },
    ]);
    await expectOpenApiDocument(document);
  });

  it("documents optional authentication as anonymous or any selected scheme", async () => {
    const securitySchemes = {
      basicAuth: { scheme: "basic" },
      bearerAuth: { scheme: "bearer" },
    } satisfies NonNullable<HttpMetadata["securitySchemes"]>;
    const app = router();
    app
      .use({ metadata: { openApi: true } })
      .use(securityMetadata(securitySchemes, true))
      .get("/optional", (line) => line);

    const document = swagger(app, { info }).document;

    expect(document.paths?.["/optional"]?.get?.security).toEqual([{}, { basicAuth: [] }, { bearerAuth: [] }]);
    await expectOpenApiDocument(document);
  });

  it("warns when a later security scheme overrides an earlier definition with the same key", async () => {
    const first = securityMetadata({ sharedAuth: { scheme: "bearer", bearerFormat: "JWT" } });
    const second = securityMetadata({
      sharedAuth: { scheme: "apiKey", in: "headers", name: "X-API-Key" },
    });
    const app = router();
    app
      .use({ metadata: { openApi: true } })
      .use(first)
      .use(second)
      .get("/overridden", (line) => line);

    const result = swagger(app, { info });

    expect(result.document.paths?.["/overridden"]?.get?.security).toEqual([{ sharedAuth: [] }]);
    expect(result.document.components?.securitySchemes).toEqual({
      sharedAuth: { type: "apiKey", in: "header", name: "X-API-Key" },
    });
    expect(result.warnings).toEqual([
      {
        code: "security-scheme-overridden",
        operation: { method: "get", path: "/overridden" },
        scheme: "sharedAuth",
        message: 'Security scheme "sharedAuth" overrides an earlier definition with the same key.',
      },
    ]);
    await expectOpenApiDocument(result.document);
  });

  it("projects operation metadata, parameters, a request body, and responses", async () => {
    const references = zodReferences();
    const body = z
      .object({ name: z.string(), note: z.string().optional() })
      .default({ name: "anonymous" })
      .register(references.registry, { description: "Create-user input" });
    const response = z.object({ id: z.string(), createdAt: z.date() });
    const app = router();

    app.post("/users/:id", (line) =>
      line
        .pipe(validateParams(z.object({ id: z.number(), orphan: z.string() })))
        .pipe(validateQuery(z.object({ tags: z.array(z.string()), page: z.number().optional() })))
        .pipe(
          validateHeaders(
            z.object({
              "x-tenant": z.string().register(references.registry, { examples: ["acme"] }),
              authorization: z.object({ scheme: z.string() }),
            }),
          ),
        )
        .pipe(validateCookies(z.object({ session: z.string().optional() })))
        .pipe(validateBody(body))
        .pipe({ metadata: { openApi: true, title: "Create user", description: "Creates one user", tags: ["users"] } })
        .pipe(jsonResponse(response, 201)),
    );

    const result = swagger(app, { info, references });
    const operation = result.document.paths?.["/users/{id}"]?.post;

    expect(operation).toMatchObject({
      summary: "Create user",
      description: "Creates one user",
      tags: ["users"],
      requestBody: {
        required: false,
        content: {
          "application/json": {
            schema: {
              type: "object",
              description: "Create-user input",
              properties: { name: { type: "string" }, note: { type: "string" } },
              required: ["name"],
            },
          },
        },
      },
      responses: {
        "201": {
          description: "Created",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  createdAt: { type: "string", format: "date-time" },
                },
              },
            },
          },
        },
      },
    });
    expect(operation?.parameters).toEqual([
      { name: "id", in: "path", required: true, schema: { type: "number" } },
      {
        name: "tags",
        in: "query",
        required: true,
        schema: { type: "array", items: { type: "string" } },
        style: "form",
        explode: true,
      },
      { name: "page", in: "query", required: false, schema: { type: "number" } },
      {
        name: "x-tenant",
        in: "header",
        required: true,
        schema: { type: "string", examples: ["acme"] },
        example: "acme",
      },
      { name: "session", in: "cookie", required: false, schema: { type: "string" } },
    ]);
    expect(result.warnings).toEqual([
      expect.objectContaining({
        code: "orphan-path-parameter",
        operation: { method: "post", path: "/users/{id}" },
        parameter: "orphan",
      }),
    ]);
    await expectOpenApiDocument(result.document);
  });

  it("merges repeated validator schemas and combines distinct response schemas", async () => {
    const first = z.object({ first: z.string(), shared: z.string().min(2) });
    const second = z.object({ second: z.number(), shared: z.string().max(4) });
    const app = router();

    app.post("/merged", (line) =>
      line
        .pipe(validateQuery(first))
        .pipe(validateQuery(second))
        .pipe(validateBody(first))
        .pipe(validateBody(second))
        .pipe(jsonResponse(first))
        .pipe(jsonResponse(first))
        .pipe(noContent(200))
        .pipe(jsonResponse(second))
        .pipe({ metadata: { openApi: true } }),
    );

    const result = swagger(app, { info });
    const operation = result.document.paths?.["/merged"]?.post;

    expect(operation?.parameters).toEqual([
      { name: "first", in: "query", required: true, schema: { type: "string" } },
      { name: "shared", in: "query", required: true, schema: { type: "string", maxLength: 4 } },
      { name: "second", in: "query", required: true, schema: { type: "number" } },
    ]);
    expect(operation).toHaveProperty("requestBody.content.application/json.schema", {
      type: "object",
      properties: {
        first: { type: "string" },
        shared: { type: "string", maxLength: 4 },
        second: { type: "number" },
      },
      required: ["first", "shared", "second"],
    });
    expect(operation).toHaveProperty("requestBody.required", true);
    expect(operation?.responses?.["200"]).toMatchObject({
      content: {
        "application/json": {
          schema: {
            anyOf: [{ properties: { first: { type: "string" } } }, { properties: { second: { type: "number" } } }],
          },
        },
      },
    });
    expect(result.warnings).toEqual([]);
    await expectOpenApiDocument(result.document);
  });

  it("documents URL-encoded bodies and merges content variants for one operation", async () => {
    const app = router();
    const json = z.object({ name: z.string(), source: z.literal("json") });
    const form = z.object({ name: z.string(), count: z.number().optional() }).default({ name: "anonymous" });
    const multipart = z.object({ name: z.string(), avatar: z.file(), attachments: z.file().array().optional() });

    app.post({ path: "/items/", contentTypes: ["application/json"] }, (line) =>
      line
        .pipe(validateBody(json))
        .pipe({ metadata: { openApi: true, operationId: "createItem" } })
        .pipe(({ body }) => ({ id: body.name }))
        .pipe(jsonResponse(z.object({ id: z.string() }), 201).describe("Item created").send()),
    );
    app.post({ path: "/items", contentTypes: ["application/x-www-form-urlencoded"] }, (line) =>
      line
        .pipe(validateUrlEncoded(form))
        .pipe({ metadata: { openApi: true, operationId: "createItem" } })
        .pipe(redirectResponse(303).describe("Back to items").send(() => "/items")),
    );
    app.post({ path: "/items", contentTypes: ["multipart/form-data"] }, (line) =>
      line.pipe(validateMultipart(multipart)).pipe({ metadata: { openApi: true } }),
    );

    const result = swagger(app, { info });
    const operation = result.document.paths?.["/items"]?.post;

    expect(operation?.operationId).toBe("createItem");
    expect(operation?.responses?.["201"]).toHaveProperty("content.application/json.schema.properties.id.type", "string");
    expect(operation?.responses?.["201"]).toHaveProperty("description", "Item created");
    expect(operation?.responses?.["303"]).toEqual({
      description: "Back to items",
      headers: { Location: { required: true, schema: { type: "string", format: "uri-reference" } } },
    });
    expect(operation?.responses?.["400"]).toHaveProperty("content.application/json.schema.properties.key.const", "invalid-request");
    expect(operation?.requestBody).toEqual({
      required: false,
      content: {
        "application/json": {
          schema: {
            type: "object",
            properties: { name: { type: "string" }, source: { type: "string", const: "json" } },
            required: ["name", "source"],
          },
        },
        "application/x-www-form-urlencoded": {
          schema: {
            type: "object",
            default: { name: "anonymous" },
            properties: { name: { type: "string" }, count: { type: "number" } },
            required: ["name"],
          },
        },
        "multipart/form-data": {
          schema: {
            type: "object",
            properties: {
              name: { type: "string" },
              avatar: { type: "string", format: "binary", contentEncoding: "binary" },
              attachments: {
                type: "array",
                items: { type: "string", format: "binary", contentEncoding: "binary" },
              },
            },
            required: ["name", "avatar"],
          },
        },
      },
    });
    expect(result.warnings).toEqual([]);
    await expectOpenApiDocument(result.document);

    app.compile();
    const server = await app.mount({ port: 0, hostname: "127.0.0.1" });
    try {
      const address = server.address();
      if (typeof address !== "object" || address === null) throw new Error("Expected a TCP server address");
      const url = `http://127.0.0.1:${address.port}/items`;
      const jsonResponse = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "item-1", source: "json" }),
      });
      expect(jsonResponse.status).toBe(201);
      expect(await jsonResponse.json()).toEqual({ id: "item-1" });

      const formResponse = await fetch(url, {
        method: "POST",
        body: new URLSearchParams({ name: "item-2" }),
        redirect: "manual",
      });
      expect(formResponse.status).toBe(303);
      expect(formResponse.headers.get("location")).toBe("/items");
      expect(await formResponse.text()).toBe("");
    } finally {
      await server[Symbol.asyncDispose]();
    }
  });

  it("takes an explicit ID and responses from a later media variant without a body schema", () => {
    const app = router();
    app.post({ path: "/items", contentTypes: ["application/json"] }, (line) =>
      line.pipe({ metadata: { openApi: true } }).pipe(noContent(200)),
    );
    app.post({ path: "/items", contentTypes: ["application/x-www-form-urlencoded"] }, (line) =>
      line.pipe({ metadata: { openApi: true, operationId: "createItem" } }).pipe(noContent(202)),
    );
    app.post({ path: "/items", contentTypes: ["text/plain"] }, (line) =>
      line.pipe({ metadata: { openApi: false, operationId: "hidden" } }).pipe(noContent()),
    );
    app.get("/hidden", (line) => line.pipe({ metadata: { openApi: false, operationId: "createItem" } }));
    app.get("/no-id", (line) => line.pipe({ metadata: { openApi: true } }));

    const { document, warnings } = swagger(app, { info });
    expect(warnings).toEqual([]);
    const operation = document.paths?.["/items"]?.post;
    expect(operation?.operationId).toBe("createItem");
    expect(operation?.responses).toEqual({ "200": { description: "OK" }, "202": { description: "Accepted" } });
    expect(document.paths?.["/no-id"]?.get).not.toHaveProperty("operationId");
  });

  it("reports disagreeing IDs on variants of one operation without discarding responses", () => {
    const app = router();
    app.post({ path: "/items", contentTypes: ["application/json"] }, (line) =>
      line.pipe({ metadata: { openApi: true, operationId: "createItem" } }).pipe(noContent(201)),
    );
    app.post({ path: "/items", contentTypes: ["application/x-www-form-urlencoded"] }, (line) =>
      line.pipe({ metadata: { openApi: true, operationId: "submitItem" } }).pipe(noContent(303)),
    );

    const { document, warnings } = swagger(app, { info });
    expect(warnings).toEqual([
      expect.objectContaining({
        code: "conflicting-operation-id",
        operation: { method: "post", path: "/items" },
        operationIds: ["createItem", "submitItem"],
      }),
    ]);
    const operation = document.paths?.["/items"]?.post;
    expect(operation).not.toHaveProperty("operationId");
    expect(operation?.responses).toEqual({ "201": { description: "Created" }, "303": { description: "See Other" } });
  });

  it("reports duplicate IDs across emitted operations and omits the duplicate ID", () => {
    const app = router();
    app.scope("/teams").get("/:id/", (line) =>
      line.pipe({ metadata: { openApi: true, operationId: "getItem" } }),
    );
    app.scope("/api").post("/items/:itemId", (line) =>
      line.pipe({ metadata: { openApi: true, operationId: "getItem" } }),
    );
    app.get("/other", (line) => line.pipe({ metadata: { openApi: true, operationId: "GetItem" } }));

    const { document, warnings } = swagger(app, { info });
    expect(warnings).toEqual([
      expect.objectContaining({
        code: "duplicate-operation-id",
        operationId: "getItem",
        operation: { method: "post", path: "/api/items/{itemId}" },
        otherOperation: { method: "get", path: "/teams/{id}" },
      }),
    ]);
    expect(document.paths?.["/teams/{id}"]?.get).not.toHaveProperty("operationId");
    expect(document.paths?.["/api/items/{itemId}"]?.post).not.toHaveProperty("operationId");
    expect(document.paths?.["/other"]?.get?.operationId).toBe("GetItem");
  });

  it("does not merge IDs or responses for overlapping media on colliding projected paths", () => {
    const app = router();
    app.post({ path: "/files/:id", contentTypes: ["application/json"] }, (line) =>
      line.pipe({ metadata: { openApi: true, operationId: "createFile" } }).pipe(noContent(201)),
    );
    app.post({ path: "/files/*id", contentTypes: ["Application/JSON; charset=utf-8"] }, (line) =>
      line.pipe({ metadata: { openApi: true, operationId: "otherFile" } }).pipe(noContent(202)),
    );

    const { document, warnings } = swagger(app, { info });
    expect(warnings).toEqual([
      expect.objectContaining({ code: "duplicate-operation", operation: { method: "post", path: "/files/{id}" } }),
    ]);
    const operation = document.paths?.["/files/{id}"]?.post;
    expect(operation?.operationId).toBe("createFile");
    expect(operation?.responses).toEqual({ "201": { description: "Created" } });
  });

  it("documents declared raw file media types alongside JSON without inventing a schema", async () => {
    const app = router();
    const response = z.object({ type: z.string(), size: z.number() });

    app.put({ path: "/avatar", contentTypes: ["Image/PNG; charset=binary", "image/jpeg", "image/png"] }, (line) =>
      line
        .pipe({ metadata: { openApi: true } })
        .pipe(validateFile(z.file().mime(["image/png", "image/jpeg"])))
        .pipe(({ file }) => ({ type: file.type, size: file.size }))
        .pipe(jsonResponse(response).send()),
    );
    app.put({ path: "/avatar", contentTypes: ["application/json"] }, (line) =>
      line.pipe({ metadata: { openApi: true } }).pipe(validateBody(z.object({ imageUrl: z.string() }))),
    );

    const { document, warnings } = swagger(app, { info });
    expect(warnings).toEqual([]);
    expect(document.paths?.["/avatar"]?.put?.requestBody).toMatchObject({
      required: false,
      content: { "application/json": { schema: { properties: { imageUrl: { type: "string" } } } } },
    });
    const requestBody = document.paths?.["/avatar"]?.put?.requestBody;
    const content = requestBody && "content" in requestBody ? requestBody.content : undefined;
    expect(Object.keys(content ?? {})).toEqual(["image/png", "image/jpeg", "application/json"]);
    expect(content?.["image/png"]).toEqual({});
    expect(content?.["image/jpeg"]).toEqual({});
    await expectOpenApiDocument(document);

    app.compile();
    const server = await app.mount({ port: 0, hostname: "127.0.0.1" });
    try {
      const address = server.address();
      if (typeof address !== "object" || address === null) throw new Error("Expected a TCP server address");
      const url = `http://127.0.0.1:${address.port}/avatar`;
      for (const type of ["image/png", "image/jpeg"]) {
        const sent = await fetch(url, {
          method: "PUT",
          headers: { "content-type": type },
          body: Uint8Array.of(0, 1, 255),
        });
        expect(sent.status).toBe(200);
        expect(await sent.json()).toEqual({ type, size: 3 });
      }
      const unsupported = await fetch(url, {
        method: "PUT", headers: { "content-type": "image/gif" }, body: Uint8Array.of(0),
      });
      expect(unsupported.status).toBe(415);
      expect(await unsupported.json()).toMatchObject({
        allowedContentTypes: ["application/json", "image/jpeg", "image/png"],
      });
    } finally {
      await server[Symbol.asyncDispose]();
    }
  });

  it("reports a missing route content type instead of inferring one from a file schema", () => {
    const app = router();
    app.put("/avatar", (line) =>
      line.pipe(validateFile(z.file().mime("image/png"))).pipe({ metadata: { openApi: true } }),
    );

    const { document, warnings } = swagger(app, { info });
    expect(document.paths?.["/avatar"]?.put?.requestBody).toBeUndefined();
    expect(warnings).toEqual([
      {
        code: "raw-file-body-content-type-missing",
        operation: { method: "put", path: "/avatar" },
        message: "Declare contentTypes on the route to document its raw file request body.",
      },
    ]);
  });

  it("omits unsupported pieces and returns structured warnings", () => {
    const app = router();
    app.get("/files/:bucket/*rest", (line) =>
      line
        .pipe({
          metadata: {
            openApi: true,
            params: z.object({ bucket: z.number(), orphan: z.string() }),
            query: z.object({ values: z.array(z.number()), nested: z.object({ value: z.string() }) }),
            headers: z.union([z.object({ one: z.string() }), z.object({ two: z.string() })]),
            body: { contentType: "text/plain", schema: z.string() },
          },
        })
        .pipe(validateBody(z.object({ value: z.string() })))
        .pipe({
          metadata: {
            responses: [
              { status: 101, content: { contentType: "application/json", schema: z.string() } },
              { status: 204, content: { contentType: "application/json", schema: z.string() } },
              { status: 222, content: { contentType: "text/plain", schema: z.string() } },
              {
                status: 200,
                content: { contentType: "application/json", schema: z.string().transform((value) => value.length) },
              },
            ],
          } as HttpMetadata,
        }),
    );

    const result = swagger(app, { info });
    const operation = result.document.paths?.["/files/{bucket}/{rest}"]?.get;

    expect(operation?.parameters).toEqual([
      { name: "bucket", in: "path", required: true, schema: { type: "number" } },
      expect.objectContaining({ name: "rest", in: "path", required: true }),
      {
        name: "values",
        in: "query",
        required: true,
        schema: { type: "array", items: { type: "number" } },
        style: "form",
        explode: true,
      },
    ]);
    expect(operation).toHaveProperty("requestBody.content.application/json.schema.properties.value.type", "string");
    expect(operation?.responses).toEqual({
      "200": { description: "OK" },
      "204": { description: "No Content" },
      "222": { description: "Response" },
      "400": expect.objectContaining({ description: "The request could not be parsed or failed validation" }),
    });
    expect(result.warnings.map((warning) => warning.code)).toEqual([
      "unsupported-content-type",
      "request-body-semantics-undefined",
      "unsupported-response-status",
      "response-body-not-allowed",
      "unsupported-content-type",
      "schema-conversion-failed",
      "unsupported-parameter-shape",
      "unsupported-parameter-group",
      "orphan-path-parameter",
      "wildcard-path-approximated",
    ]);
  });

  it("preserves one-way references and inlines a reference used in both directions", async () => {
    const references = zodReferences();
    const Shared = references.asReference(z.object({ shared: z.string() }), "Shared");
    const Input = references.asReference(z.object({ input: z.string() }), "Input");
    const Output = references.asReference(z.object({ output: z.string() }), "Output");
    const app = router();

    app.post("/references", (line) =>
      line
        .pipe(validateBody(z.object({ input: Input, shared: Shared })))
        .pipe(jsonResponse(z.object({ output: Output, shared: Shared })))
        .pipe({ metadata: { openApi: true } }),
    );

    const result = swagger(app, { info, references });
    const operation = result.document.paths?.["/references"]?.post;

    expect(result.document.components?.schemas).toHaveProperty("Input");
    expect(result.document.components?.schemas).toHaveProperty("Output");
    expect(result.document.components?.schemas).not.toHaveProperty("Shared");
    expect(operation).toHaveProperty(
      "requestBody.content.application/json.schema.properties.input.$ref",
      "#/components/schemas/Input",
    );
    expect(operation).not.toHaveProperty("requestBody.content.application/json.schema.properties.shared.$ref");
    expect(operation).toHaveProperty(
      "responses.200.content.application/json.schema.properties.output.$ref",
      "#/components/schemas/Output",
    );
    expect(result.warnings).toEqual([
      expect.objectContaining({ code: "reference-direction-conflict", referenceName: "Shared" }),
    ]);
    await expectOpenApiDocument(result.document);
  });
});

it("documents only the validator's 400 while preserving runtime 413 and 415", async () => {
  const app = router();
  app.use({ metadata: { openApi: true } }).post("/items", (line) =>
    line
      .pipe(setRequestDefaults({ bodySize: 64 }))
      .pipe(validateBody(z.object({
        secret: z.string().refine(() => false, { error: ({ input }) => `Invalid value: ${input}` }),
        count: z.number(),
      }))),
  );
  app.get("/cookies", (line) =>
    line.pipe({ metadata: { openApi: true } }).pipe(validateCookies(z.object({ session: z.string() }))),
  );
  app.post("/multipart", (line) =>
    line.pipe({ metadata: { openApi: true } }).pipe(validateMultipart(z.object({ title: z.string() }))),
  );

  const { document, warnings } = swagger(app, { info });
  expect(warnings).toEqual([]);
  const responses = document.paths?.["/items"]?.post?.responses;
  expect(Object.keys(responses ?? {})).toEqual(["400"]);
  const response = responses?.["400"];
  const schema = response && "content" in response ? response.content?.["application/json"]?.schema : undefined;
  if (typeof schema !== "object" || schema === null) throw new Error("Expected an inline response schema");
  await expectOpenApiDocument(document);

  const uri = "https://typeline-http.test/schemas/invalid-request";
  registerSchema(JSON.parse(JSON.stringify({
    $schema: "https://spec.openapis.org/oas/3.1/dialect/base",
    $id: uri,
    ...schema,
  })));
  try {
    app.compile();
    const server = await app.mount({ port: 0, hostname: "127.0.0.1" });
    try {
      const address = server.address();
      if (typeof address !== "object" || address === null) throw new Error("Expected a TCP server address");
      const base = `http://127.0.0.1:${address.port}`;
      const json = (body: string, contentType = "application/json") =>
        fetch(`${base}/items`, { method: "POST", body, headers: { "content-type": contentType } });
      const invalidRequests = [
        [() => json('{"secret":"never echo this","count":"wrong"}'), "body", [
          { path: ["secret"], code: "custom" },
          { path: ["count"], code: "invalid_type" },
        ]],
        [() => json('{"secret":'), "body", [{ path: [], code: "invalid_json" }]],
        [() => fetch(`${base}/cookies`, { headers: { cookie: "malformed" } }), "cookies", [{ path: [], code: "invalid_cookie" }]],
        [() => fetch(`${base}/multipart`, {
          method: "POST",
          headers: { "content-type": "multipart/form-data; boundary=example" },
          body: "--example\r\nContent-Disposition: form-data; name=\"title\"\r\n\r\nmissing end",
        }), "body", [{ path: [], code: "invalid_multipart" }]],
      ] as const;
      for (const [send, source, issues] of invalidRequests) {
        const result = await send();
        const body = z.record(z.string(), z.json()).parse(await result.json());
        expect(result.status).toBe(400);
        expect(body).toEqual({ error: "BadRequest", statusCode: 400, key: "invalid-request", source, issues });
        expect((await validate(uri, body)).valid).toBe(true);
      }

      const tooLarge = await json("x".repeat(65));
      expect(tooLarge.status).toBe(413);
      expect(await tooLarge.json()).toMatchObject({ maximumBodySize: 64 });

      const wrongType = await json("not json", "text/plain");
      expect(wrongType.status).toBe(415);
      expect(await wrongType.json()).toMatchObject({ allowedContentTypes: ["application/json"] });
    } finally {
      await server[Symbol.asyncDispose]();
    }
  } finally {
    unregisterSchema(uri);
  }
});

describe("documented HTTP errors", () => {
  class ItemConflict extends Error {
    constructor(readonly id: string) {
      super("private persistence message");
    }
  }

  const itemConflict = httpError(ItemConflict, {
    status: 409,
    key: "item-conflict",
    description: "An item already has this ID",
    fields: z.object({ id: z.string() }),
    toFields: (error) => ({ id: error.id }),
  });
  const itemLocked = httpError(RangeError, {
    status: 409,
    key: "item-locked",
    description: "An item cannot be changed while it is locked",
  });

  it("documents both registered variants and sends a body the document accepts", async () => {
    const app = router({ onError: defaultErrorHandler([itemConflict, itemLocked]) });
    app.scope("/api").use(swaggerErrors([itemConflict])).get("/items", (line) =>
      line
        .pipe({ metadata: { openApi: true } })
        .pipe(swaggerErrors([itemConflict, itemLocked]))
        .pipe(() => {
          throw new ItemConflict("item-1");
        }),
    );

    const { document, warnings } = swagger(app, { info });
    const operation = document.paths?.["/api/items"]?.get;
    const response = operation?.responses?.["409"];
    expect(warnings).toEqual([]);
    expect(Object.keys(operation?.responses ?? {})).toEqual(["409"]);
    expect(response).toMatchObject({
      description: "An item already has this ID\n\nAn item cannot be changed while it is locked",
      content: { "application/json": { schema: { oneOf: [expect.any(Object), expect.any(Object)] } } },
    });
    await expectOpenApiDocument(document);

    const uri = "https://typeline-http.test/schemas/documented-error-response";
    const schema = response && "content" in response ? response.content?.["application/json"]?.schema : undefined;
    if (typeof schema !== "object" || schema === null) throw new Error("Expected an inline response schema");
    registerSchema(JSON.parse(JSON.stringify({
      $schema: "https://spec.openapis.org/oas/3.1/dialect/base",
      $id: uri,
      ...schema,
    })));
    try {
      app.compile();
      const server = await app.mount({ port: 0, hostname: "127.0.0.1" });
      try {
        const address = server.address();
        if (typeof address !== "object" || address === null) throw new Error("Expected a TCP server address");
        const sent = await fetch(`http://127.0.0.1:${address.port}/api/items`);
        const body = z.record(z.string(), z.json()).parse(await sent.json());
        expect(sent.status).toBe(409);
        expect(body).toEqual({ error: "Conflict", statusCode: 409, key: "item-conflict", id: "item-1" });
        expect((await validate(uri, body)).valid).toBe(true);
        expect((await validate(uri, { ...body, id: 1 })).valid).toBe(false);
      } finally {
        await server[Symbol.asyncDispose]();
      }
    } finally {
      unregisterSchema(uri);
    }
  });

  it("warns for mapped declarations absent from the actual handler, even if a key matches", () => {
    const sameKey = httpError(ItemConflict, { status: 409, key: "item-conflict" });
    const handlers = [defaultErrorHandler([sameKey]), () => undefined];
    for (const onError of handlers) {
      const app = router({ onError });
      app.get("/items", (line) =>
        line.pipe({ metadata: { openApi: true } }).pipe(swaggerErrors([itemConflict, itemConflict, itemLocked])),
      );
      app.get("/hidden", (line) => line.pipe(swaggerErrors([itemConflict])));

      const { warnings } = swagger(app, { info });
      expect(warnings).toEqual([
        expect.objectContaining({
          code: "unregistered-http-error",
          key: "item-conflict",
          operation: { method: "get", path: "/items" },
        }),
        expect.objectContaining({
          code: "unregistered-http-error",
          key: "item-locked",
          operation: { method: "get", path: "/items" },
        }),
      ]);
    }
  });

  it("does not require handler registration for self-sending errors", () => {
    class ItemNotFound extends NotFound {
      static readonly status = 404;
      static readonly schema = z.object({ error: z.literal("NotFound"), statusCode: z.literal(404) });
    }

    const app = router();
    app.get("/items/:id", (line) =>
      line.pipe({ metadata: { openApi: true } }).pipe(swaggerErrors([ItemNotFound])),
    );
    const { document, warnings } = swagger(app, { info });

    expect(warnings).toEqual([]);
    expect(document.paths?.["/items/{id}"]?.get?.responses?.["404"]).toMatchObject({
      content: { "application/json": { schema: { properties: { error: { const: "NotFound" } } } } },
    });
  });
});

it("documents and returns a 404 only for a nullish lookup result", async () => {
  const app = router();
  const api = app.use({ metadata: { openApi: true } });
  const resultSchema = z.union([z.literal(false), z.object({ id: z.string() })]);
  const cases = [
    { path: "/missing", lookup: null, status: 404 },
    { path: "/absent", lookup: undefined, status: 404 },
    { path: "/false", lookup: false, status: 200 },
    { path: "/found", lookup: { id: "item-1" }, status: 200 },
  ] as const;

  for (const { path, lookup } of cases) {
    api.get(path, (line) =>
      line.pipe(() => lookup).pipe(throwIfNotFound()).pipe(jsonResponse(resultSchema).send()),
    );
  }

  const { document, warnings } = swagger(app, { info });
  expect(warnings).toEqual([]);
  await expectOpenApiDocument(document);
  const expectedError = { error: "NotFound", statusCode: 404 };
  for (const { path } of cases) {
    expect(document.paths?.[path]?.get?.responses?.["404"]).toMatchObject({
      content: { "application/json": {
        schema: {
          properties: {
            error: { const: expectedError.error },
            statusCode: { const: expectedError.statusCode },
          },
          required: ["error", "statusCode"],
        },
      } },
    });
  }

  app.compile();
  const server = await app.mount({ port: 0, hostname: "127.0.0.1" });
  try {
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("Expected a TCP server address");
    for (const { path, lookup, status } of cases) {
      const sent = await fetch(`http://127.0.0.1:${address.port}${path}`);
      expect(sent.status).toBe(status);
      expect(await sent.json()).toEqual(lookup ?? expectedError);
    }
  } finally {
    await server[Symbol.asyncDispose]();
  }
});

async function expectOpenApiDocument(document: unknown): Promise<void> {
  const result = await validate("https://spec.openapis.org/oas/3.1/schema-base", JSON.parse(JSON.stringify(document)));
  expect(result.valid).toBe(true);
}
