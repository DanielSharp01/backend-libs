import { z } from "zod";

import { httpError } from "./documented-error";
import { InvalidRequestFailure } from "./errors";

export const invalidRequest = httpError(InvalidRequestFailure, {
  status: 400,
  key: "invalid-request",
  description: "The request could not be parsed or failed validation",
  fields: z.object({
    source: z.enum(["body", "headers", "cookies", "query", "params"]),
    issues: z.array(z.object({ path: z.array(z.union([z.string(), z.number()])), code: z.string() })),
  }),
  toFields: ({ source, issues }) => ({ source, issues }),
});
