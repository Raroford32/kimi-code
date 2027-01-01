import { z } from 'zod';

const converted = new WeakMap<z.ZodType, Record<string, unknown>>();

/**
 * Returns the same object for the same schema. Each agent has its own tools, and the compiled check of their arguments is
 * kept for each object, so without this every agent would take time and memory for checks of its own.
 */
export function toInputJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const known = converted.get(schema);
  if (known !== undefined) return known;
  const jsonSchema = convert(schema);
  converted.set(schema, jsonSchema);
  return jsonSchema;
}

function convert(schema: z.ZodType): Record<string, unknown> {
  const jsonSchema = z.toJSONSchema(schema, {
    target: 'draft-7',
    io: 'input',
  });
  closeObjectNodes(jsonSchema);
  if (
    jsonSchema['type'] === undefined &&
    (jsonSchema['anyOf'] !== undefined || jsonSchema['oneOf'] !== undefined)
  ) {
    jsonSchema['type'] = 'object';
  }
  return jsonSchema;
}

function closeObjectNodes(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) closeObjectNodes(item);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  const node = value as Record<string, unknown>;
  if (node['type'] === 'object' && node['additionalProperties'] === undefined) {
    node['additionalProperties'] = false;
  }
  for (const child of Object.values(node)) {
    closeObjectNodes(child);
  }
}
