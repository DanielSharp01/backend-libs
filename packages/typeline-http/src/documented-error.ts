import { STATUS_CODES } from "node:http";
import { z, type output, type ZodObject, type ZodType } from "zod";

import { JsonHttpError } from "./http-error";
import type { HttpMetadata } from "./metadata";

export interface DocumentedHttpError {
  readonly status: number;
  readonly schema: ZodType;
  readonly description?: string;
}

export interface HttpErrorMapping extends DocumentedHttpError {
  readonly key: string;
  resolve(error: unknown): JsonHttpError | undefined;
}

type ErrorClass<T extends Error> = (abstract new (...args: never[]) => T) & {
  is?(error: unknown): error is T;
};

interface ErrorOptions<T extends Error> {
  status: number;
  key: string;
  description?: string;
  when?: (error: T) => boolean;
}

type ErrorFields<T extends Error, TFields extends ZodObject> =
  | { fields?: never; toFields?: never }
  | { fields: TFields; toFields: (error: T) => output<NoInfer<TFields>> };

const statusNames: Readonly<Partial<Record<number, string>>> = {
  413: "PayloadTooLarge",
  414: "URITooLong",
  418: "ImATeapot",
  422: "UnprocessableEntity",
  505: "HTTPVersionNotSupported",
};

export function httpError<T extends Error, TFields extends ZodObject>(
  errorClass: ErrorClass<T>,
  { status, key, description, when, fields, toFields }: ErrorOptions<T> & ErrorFields<T, TFields>,
): HttpErrorMapping {
  assertErrorStatus(status);
  const name = statusNames[status] ?? STATUS_CODES[status]?.replace(/[^a-zA-Z0-9]/g, "") ?? "HttpError";
  const shape = fields?.shape ?? {};
  for (const reserved of ["error", "statusCode", "key"]) {
    if (Object.hasOwn(shape, reserved)) {
      throw new TypeError(`HTTP error fields cannot contain the reserved "${reserved}" key.`);
    }
  }
  const schema = z.object({ ...shape, error: z.literal(name), statusCode: z.literal(status), key: z.literal(key) });
  const matches = (error: unknown): error is T => errorClass.is ? errorClass.is(error) : error instanceof errorClass;

  return {
    status,
    key,
    schema,
    ...(description === undefined ? {} : { description }),
    resolve(error) {
      if (!matches(error)) return undefined;
      if (when !== undefined && !when(error)) return undefined;
      return new JsonHttpError(name, status, { ...toFields?.(error), key });
    },
  };
}

export function swaggerErrors(
  errors: readonly (DocumentedHttpError | HttpErrorMapping)[],
): { metadata: Required<Pick<HttpMetadata, "responses">> } {
  return {
    metadata: {
      responses: errors.map((error) => {
        assertErrorStatus(error.status);
        return {
          status: error.status,
          content: { contentType: "application/json", schema: error.schema },
          ...(error.description === undefined ? {} : { description: error.description }),
          ...("resolve" in error ? { errorMapping: error } : {}),
        };
      }),
    },
  };
}

function assertErrorStatus(status: number): void {
  if (!Number.isInteger(status) || status < 400 || status > 599) {
    throw new TypeError(`HTTP error status must be an integer from 400 to 599, got ${status}.`);
  }
}
