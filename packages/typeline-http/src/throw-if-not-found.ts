import { z } from "zod";

import { swaggerErrors } from "./documented-error";
import { NotFound } from "./http-error";

const notFound = swaggerErrors([{
  status: 404,
  description: "The requested resource was not found",
  schema: z.object({ error: z.literal("NotFound"), statusCode: z.literal(404) }),
}]);

/** Documents and throws a 404 for a null or undefined lookup result. */
export function throwIfNotFound<T>() {
  return {
    metadata: notFound.metadata,
    mw(input: T | null | undefined): NonNullable<T> {
      if (input === null || input === undefined) throw new NotFound();
      return input;
    },
  };
}
