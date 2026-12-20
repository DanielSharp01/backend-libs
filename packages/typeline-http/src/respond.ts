import { stop } from "@danielsharp/typeline";
import type { output, ZodType } from "zod";

import { BadRequest } from "./http-error";
import type { HttpMetadata, HttpResponseMetadata } from "./metadata";
import { assertRedirectStatus, type HttpRedirectStatus } from "./response";
import type { HttpContext } from "./router";

type ResponseMetadata = Required<Pick<HttpMetadata, "responses">>;

interface ResponseStep<TInput> {
  readonly metadata: ResponseMetadata;
  mw(input: TInput, context: HttpContext): Promise<never>;
}

interface ResponseBuilder<TBody> {
  readonly metadata: ResponseMetadata;
  describe(description: string): ResponseBuilder<TBody>;
  send(): ResponseStep<TBody>;
  send<TInput>(selector: (input: TInput) => TBody): ResponseStep<TInput>;
}

interface NoContentBuilder {
  readonly metadata: ResponseMetadata;
  describe(description: string): NoContentBuilder;
  send(): ResponseStep<unknown>;
}

export function jsonResponse<TSchema extends ZodType>(schema: TSchema, status = 200): ResponseBuilder<output<TSchema>> {
  assertFinalResponseStatus(status);
  assertJsonResponseStatus(status);
  const response: HttpResponseMetadata = { status, content: { contentType: "application/json", schema } };
  return responseBuilder(response, (body, { res }) => {
    const serialized = JSON.stringify(body);
    if (serialized === undefined) throw new TypeError("JSON response output could not be serialized.");
    res.status(status).header("content-type", "application/json; charset=utf-8").send(serialized);
  });
}

export function noContent(status = 204): NoContentBuilder {
  assertFinalResponseStatus(status);
  return noContentBuilder(status);
}

export interface RedirectResponseOptions {
  /** Only follow locations on this origin; anything else is a 400. Absolute URLs are refused even when they name this host. */
  sameOrigin?: boolean;
}

export function redirectResponse(
  status: HttpRedirectStatus,
  { sameOrigin = false }: RedirectResponseOptions = {},
): ResponseBuilder<string> {
  assertRedirectStatus(status);
  return responseBuilder<string>(
    {
      status,
      headers: { Location: { required: true, schema: { type: "string", format: "uri-reference" } } },
    },
    (location, { res }) => res.redirect(sameOrigin ? sameOriginLocation(location) : location, status),
  );
}

function responseBuilder<TBody>(
  response: HttpResponseMetadata,
  write: (body: TBody, context: HttpContext) => void,
): ResponseBuilder<TBody> {
  const metadata = { responses: [response] };

  async function mw(body: TBody, context: HttpContext): Promise<never> {
    write(body, context);
    return stop();
  }

  function send(): ResponseStep<TBody>;
  function send<TInput>(selector: (input: TInput) => TBody): ResponseStep<TInput>;
  function send<TInput>(selector?: (input: TInput) => TBody): ResponseStep<TBody> | ResponseStep<TInput> {
    if (selector === undefined) return { metadata, mw };
    return {
      metadata,
      async mw(input: TInput, context: HttpContext) {
        write(selector(input), context);
        return stop();
      },
    };
  }

  return { metadata, describe: (description) => responseBuilder({ ...response, description }, write), send };
}

function noContentBuilder(status: number, description?: string): NoContentBuilder {
  const metadata = { responses: [{ status, ...(description === undefined ? {} : { description }) }] };
  return {
    metadata,
    describe: (next) => noContentBuilder(status, next),
    send: () => ({
      metadata,
      async mw(_input, { res }) {
        res.status(status).send();
        return stop();
      },
    }),
  };
}

const PLACEHOLDER_ORIGIN = "http://same-origin.invalid";

// Resolved the way a browser would, so "//host", "/\host" and tab or newline tricks all land on another origin.
// The re-serialized path is sent instead of the input, so the browser follows exactly what was checked.
function sameOriginLocation(location: string): string {
  let url: URL;
  try {
    url = new URL(location, PLACEHOLDER_ORIGIN);
  } catch {
    throw new BadRequest({ redirect: "invalid location" });
  }
  if (url.origin !== PLACEHOLDER_ORIGIN) throw new BadRequest({ redirect: "not same-origin" });
  return url.pathname + url.search + url.hash;
}

function assertFinalResponseStatus(status: number): void {
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    throw new TypeError("HTTP response status must be an integer between 200 and 599.");
  }
}

function assertJsonResponseStatus(status: number): void {
  if (status === 204 || status === 205 || status === 304) {
    throw new TypeError(`HTTP status ${status} cannot include JSON response content.`);
  }
}
