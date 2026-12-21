import { expectTypeOf } from "vitest";
import { z } from "zod";

import {
  ZodError,
  ZodSchemaConversionError,
  zodJsonSchemas,
  zodJsonString,
  zodJsonify,
  zodMapEachKey,
  zodStringify,
  type ZodJsonSchemasResult,
  type ZodJsonify,
  type ZodStringify,
  type FlatZodObject,
} from "../src/index";

expectTypeOf(ZodError.is).toBeFunction();
expectTypeOf(ZodSchemaConversionError.is).toBeFunction();
expectTypeOf(zodJsonString).toBeFunction();
expectTypeOf(zodJsonify).toBeFunction();
expectTypeOf(zodMapEachKey).toBeFunction();
expectTypeOf(zodJsonSchemas).toBeFunction();
expectTypeOf(zodStringify).toBeFunction();

expectTypeOf(
  zodJsonSchemas({ schemas: { value: { schemas: [z.string()], io: "input" } } }),
).toEqualTypeOf<ZodJsonSchemasResult>();

zodJsonSchemas({
  schemas: {
    value: {
      // @ts-expect-error A projection must contain at least one schema.
      schemas: [],
      io: "input",
    },
  },
});

const schema = z.object({ createdAt: z.date(), count: z.number() });
expectTypeOf<ZodJsonify<typeof schema>>().not.toBeNever();
expectTypeOf<ZodStringify<typeof schema>>().not.toBeNever();
expectTypeOf<FlatZodObject<typeof schema>>().not.toBeNever();
