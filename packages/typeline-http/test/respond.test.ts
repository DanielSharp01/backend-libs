import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { isPipelineStop, typeline } from "@danielsharp/typeline";

import { BadRequest } from "../src/http-error";
import type { HttpResponse } from "../src/response";
import type { HttpMetadata } from "../src/metadata";
import { jsonResponse, noContent, redirectResponse } from "../src/respond";
import type { HttpContext } from "../src/router";

describe("HTTP response helpers", () => {
  it("serializes and sends a selected typed JSON response", async () => {
    let transforms = 0;
    const schema = z.object({ value: z.string() }).transform((value) => {
      transforms++;
      return { length: value.value.length };
    });
    const response = mockResponse();
    const builder = jsonResponse(schema, 201);
    const sender = builder.describe("Created").send((input: { length: number }) => ({ length: input.length }));
    const sending = typeline<{ length: number }, { length: number }, HttpContext, HttpMetadata>()
      .pipe(sender)
      .push({ length: 4 }, context(response.value));

    await expect(sending).rejects.toSatisfy(isPipelineStop);
    expect(transforms).toBe(0);
    expect(response.status).toHaveBeenCalledWith(201);
    expect(response.header).toHaveBeenCalledWith("content-type", "application/json; charset=utf-8");
    expect(response.send).toHaveBeenCalledWith('{"length":4}');
    expect(sender.metadata).toEqual({
      responses: [
        {
          status: 201,
          description: "Created",
          content: { contentType: "application/json", schema },
        },
      ],
    });
    expect(builder.metadata.responses[0]?.description).toBeUndefined();
  });

  it("finishes selection and serialization before changing the response", async () => {
    const selectionFailure = new Error("selection failed");
    const selectionResponse = mockResponse();
    const failedSelection = typeline<{}, {}, HttpContext, HttpMetadata>()
      .pipe(
        jsonResponse(z.any()).send(() => {
          throw selectionFailure;
        }),
      )
      .push({}, context(selectionResponse.value));

    await expect(failedSelection).rejects.toBe(selectionFailure);
    expectResponseUntouched(selectionResponse);

    const serializationResponse = mockResponse();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const failedSerialization = jsonResponse(z.any()).send();

    await expect(failedSerialization.mw(cyclic, context(serializationResponse.value))).rejects.toBeInstanceOf(
      TypeError,
    );
    expectResponseUntouched(serializationResponse);
  });

  it("ends a response without content and records bodyless metadata", async () => {
    const response = mockResponse();
    const end = noContent().describe("Deleted").send();

    const requestContext = context(response.value);
    const ending = typeline<{}, {}, HttpContext, HttpMetadata>().pipe(end).push({}, requestContext);

    await expect(ending).rejects.toSatisfy(isPipelineStop);
    expect(response.status).toHaveBeenCalledWith(204);
    expect(response.header).not.toHaveBeenCalled();
    expect(response.send).toHaveBeenCalledWith();
    expect(end.metadata).toEqual({ responses: [{ status: 204, description: "Deleted" }] });
  });

  it("redirects to a selected location and records bodyless metadata", async () => {
    const response = mockResponse();
    const redirect = redirectResponse(303);
    const requestContext = context(response.value);
    const redirecting = typeline<{ destination: string }, { destination: string }, HttpContext, HttpMetadata>()
      .pipe(redirect.send((input) => input.destination))
      .push({ destination: "/complete" }, requestContext);

    await expect(redirecting).rejects.toSatisfy(isPipelineStop);
    expect(response.redirect).toHaveBeenCalledWith("/complete", 303);
    expect(redirect.metadata).toEqual({
      responses: [{ status: 303, headers: { Location: { required: true, schema: { type: "string", format: "uri-reference" } } } }],
    });
  });

  it("follows same-origin locations as the browser would resolve them", async () => {
    for (const [location, expected] of [
      ["/capture/", "/capture/"],
      ["/a/../b?x=1#top", "/b?x=1#top"],
      ["relative", "/relative"],
      ["?page=2", "/?page=2"],
    ]) {
      const response = mockResponse();
      const redirecting = typeline<string, string, HttpContext, HttpMetadata>()
        .pipe(redirectResponse(302, { sameOrigin: true }).send())
        .push(location!, context(response.value));

      await expect(redirecting).rejects.toSatisfy(isPipelineStop);
      expect(response.redirect).toHaveBeenCalledWith(expected, 302);
    }
  });

  it("refuses locations that leave the origin", async () => {
    for (const location of [
      "https://evil.example/",
      "//evil.example/",
      "/\\evil.example/",
      "/\t/evil.example/",
      "javascript:alert(1)",
      "http://[",
    ]) {
      const response = mockResponse();
      const redirecting = typeline<string, string, HttpContext, HttpMetadata>()
        .pipe(redirectResponse(302, { sameOrigin: true }).send())
        .push(location, context(response.value));

      await expect(redirecting).rejects.toBeInstanceOf(BadRequest);
      expectResponseUntouched(response);
    }
  });

  it("finishes redirect selection before changing the response", async () => {
    const failure = new Error("selection failed");
    const response = mockResponse();
    const redirect = typeline<{}, {}, HttpContext, HttpMetadata>()
      .pipe(
        redirectResponse(302).send(() => {
          throw failure;
        }),
      )
      .push({}, context(response.value));

    await expect(redirect).rejects.toBe(failure);
    expectResponseUntouched(response);
  });

  it("declares responses without sending or changing the pipe input", async () => {
    const schema = z.object({ error: z.string() });
    const response = mockResponse();
    const line = typeline<{ id: number }, { id: number }, HttpContext, HttpMetadata>()
      .pipe(jsonResponse(schema, 422).describe("Rejected"))
      .pipe(noContent(404))
      .pipe(redirectResponse(303));
    const input = { id: 1 };

    await expect(line.push(input, context(response.value))).resolves.toBe(input);
    expectResponseUntouched(response);
    expect(line.metadata.slice(0, 2)).toEqual([
      { responses: [{ status: 422, description: "Rejected", content: { contentType: "application/json", schema } }] },
      { responses: [{ status: 404 }] },
    ]);
  });

  it("rejects invalid and body-forbidden statuses when helpers are created", () => {
    const schema = z.string();
    for (const status of [99, 100, 199, 600, 200.5, Number.NaN, "default" as never]) {
      expect(() => jsonResponse(schema, status)).toThrow(TypeError);
      expect(() => noContent(status)).toThrow(TypeError);
    }
    for (const status of [204, 205, 304]) {
      expect(() => jsonResponse(schema, status)).toThrow(`HTTP status ${status} cannot include JSON response content.`);
      expect(() => noContent(status)).not.toThrow();
    }
    for (const status of [200, 300, 304, 305, 306, 309, 400]) {
      expect(() => redirectResponse(status as never)).toThrow("HTTP redirect status must be 301, 302, 303, 307, or 308.");
    }
  });
});

interface MockResponse {
  readonly value: HttpResponse;
  readonly status: ReturnType<typeof vi.fn>;
  readonly header: ReturnType<typeof vi.fn>;
  readonly redirect: ReturnType<typeof vi.fn>;
  readonly send: ReturnType<typeof vi.fn>;
}

function mockResponse(): MockResponse {
  const value = {} as HttpResponse;
  const status = vi.fn(() => value);
  const header = vi.fn(() => value);
  const redirect = vi.fn(() => value);
  const send = vi.fn(() => value);
  Object.assign(value, { status, header, redirect, send });
  return { value, status, header, redirect, send };
}

function context(response: HttpResponse): HttpContext {
  return { req: {} as HttpContext["req"], res: response };
}

function expectResponseUntouched(response: MockResponse): void {
  expect(response.status).not.toHaveBeenCalled();
  expect(response.header).not.toHaveBeenCalled();
  expect(response.redirect).not.toHaveBeenCalled();
  expect(response.send).not.toHaveBeenCalled();
}
