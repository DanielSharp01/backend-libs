import { expectTypeOf } from "vitest";
import { z } from "zod";

import { stop, typeline, type Typeline } from "@danielsharp/typeline";

import type { HttpMetadata } from "../src/metadata";
import { jsonResponse, noContent, redirectResponse } from "../src/respond";
import type { HttpContext } from "../src/router";
import { validateQuery } from "../src/validate";

type OutputOf<T> = T extends Typeline<any, infer TOutput, any, any> ? TOutput : never;

const responseSchema = z.object({ page: z.number() });
const route = typeline<{}, {}, HttpContext, HttpMetadata>().pipe(validateQuery(z.object({ page: z.coerce.number() })));
type RouteInput = OutputOf<typeof route>;
declare const routeInput: RouteInput;
expectTypeOf(routeInput.query.page).toEqualTypeOf<number>();
expectTypeOf<RouteInput>().not.toHaveProperty("req");

const sender = jsonResponse(responseSchema).describe("Page returned").send();

const ended = route.pipe(jsonResponse(responseSchema).send((input) => ({ page: input.query.page })));
const bodyless = route.pipe(noContent().send());
const redirected = route.pipe(redirectResponse(302).send((input) => `/pages/${input.query.page}`));
const bareTerminal = route.pipe({ mw: async () => stop() });
const functionTerminal = route.pipe(async () => stop());
expectTypeOf<OutputOf<typeof ended>>().toBeNever();
expectTypeOf<OutputOf<typeof bodyless>>().toBeNever();
expectTypeOf<OutputOf<typeof redirected>>().toBeNever();
expectTypeOf<OutputOf<typeof bareTerminal>>().toBeNever();
expectTypeOf<OutputOf<typeof functionTerminal>>().toBeNever();

const asyncObject = route.pipe({ mw: async (input) => ({ ...input, ready: true as const }) });
expectTypeOf<OutputOf<typeof asyncObject>["ready"]>().toEqualTypeOf<true>();

const documented = route.pipe(jsonResponse(responseSchema, 200)).pipe(noContent(404));
expectTypeOf<OutputOf<typeof documented>["query"]["page"]>().toEqualTypeOf<number>();

expectTypeOf(sender.mw).parameter(0).toEqualTypeOf<{ page: number }>();
expectTypeOf(sender.mw).parameter(1).toEqualTypeOf<HttpContext>();
expectTypeOf(sender.mw({ page: 1 }, {} as HttpContext)).toEqualTypeOf<Promise<never>>();
expectTypeOf(noContent().send().mw({}, {} as HttpContext)).toEqualTypeOf<Promise<never>>();
expectTypeOf(redirectResponse(303).send().mw("/complete", {} as HttpContext)).toEqualTypeOf<Promise<never>>();

// @ts-expect-error The sender input must match the schema output.
sender.mw({ page: "wrong" }, {} as HttpContext);

// @ts-expect-error The selector must produce the JSON schema output.
route.pipe(jsonResponse(responseSchema).send((input: RouteInput) => ({ page: String(input.query.page) })));

// @ts-expect-error Response declarations require a numeric status.
jsonResponse(responseSchema, "default");
// @ts-expect-error Response declarations require a numeric status.
noContent("default");

// @ts-expect-error No-content responses cannot accept a selector.
noContent().send(() => ({ value: 1 }));

// @ts-expect-error Redirect middleware accepts only redirect response statuses.
redirectResponse(304);
// @ts-expect-error Redirect selectors must return a location string.
route.pipe(redirectResponse(303).send((input: RouteInput) => input.query.page));
