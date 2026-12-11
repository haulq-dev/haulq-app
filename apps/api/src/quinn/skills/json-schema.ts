/**
 * zod → JSON Schema for strict tool use.
 *
 * Deliberately small: it handles the zod types skills use and throws on
 * anything else, so a skill can't ship a schema the API would read
 * differently from how zod validates it.
 *
 * Strict tool use wants `additionalProperties: false` and every property in
 * `required`. So `.optional()` and `.default()` are refused; write
 * `.nullable()` and let `null` mean "not given". Range checks (`.min`,
 * `.max`) are enforced by zod when the skill runs, not sent to the API: write
 * the range into the field's `.describe()` so the model knows it.
 */

import type { z } from 'zod';

type JsonSchema = Record<string, unknown>;

interface Def {
  typeName: string;
  description?: string;
  checks?: Array<{ kind: string }>;
  values?: readonly string[];
  innerType?: z.ZodTypeAny;
  type?: z.ZodTypeAny;
  shape?: () => Record<string, z.ZodTypeAny>;
  unknownKeys?: string;
}

function withDescription(schema: JsonSchema, def: Def): JsonSchema {
  return def.description ? { ...schema, description: def.description } : schema;
}

export function jsonSchemaFor(schema: z.ZodTypeAny, path = 'input'): JsonSchema {
  const def = schema._def as Def;
  switch (def.typeName) {
    case 'ZodObject': {
      const shape = def.shape!();
      const properties: Record<string, JsonSchema> = {};
      for (const [key, value] of Object.entries(shape)) {
        properties[key] = jsonSchemaFor(value, `${path}.${key}`);
      }
      return withDescription(
        { type: 'object', properties, required: Object.keys(shape), additionalProperties: false },
        def,
      );
    }
    case 'ZodString':
      return withDescription({ type: 'string' }, def);
    case 'ZodNumber':
      return withDescription(
        { type: def.checks?.some((c) => c.kind === 'int') ? 'integer' : 'number' },
        def,
      );
    case 'ZodBoolean':
      return withDescription({ type: 'boolean' }, def);
    case 'ZodEnum':
      return withDescription({ type: 'string', enum: [...def.values!] }, def);
    case 'ZodArray':
      return withDescription({ type: 'array', items: jsonSchemaFor(def.type!, `${path}[]`) }, def);
    case 'ZodNullable': {
      const inner = jsonSchemaFor(def.innerType!, path);
      const { description, ...rest } = inner;
      const merged = def.description ?? description;
      return { anyOf: [rest, { type: 'null' }], ...(merged ? { description: merged } : {}) };
    }
    case 'ZodOptional':
    case 'ZodDefault':
      throw new Error(
        `${path}: strict tools need every field required. Use .nullable() instead of .optional()/.default().`,
      );
    default:
      throw new Error(`${path}: ${def.typeName} isn't supported in skill inputs.`);
  }
}
