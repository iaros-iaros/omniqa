/** The JSON-schema subset model decisions are validated against. Kept small on purpose: enums, objects, arrays, primitives. */
export interface JsonSchema {
  type?: "object" | "string" | "number" | "integer" | "boolean" | "array";
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean;
  enum?: (string | number)[];
  items?: JsonSchema;
  description?: string;
}

function typeMatches(type: NonNullable<JsonSchema["type"]>, value: unknown): boolean {
  switch (type) {
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    case "array":
      return Array.isArray(value);
    case "integer":
      return Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    default:
      return typeof value === type;
  }
}

const ARTICLE: Record<NonNullable<JsonSchema["type"]>, string> = {
  object: "an object",
  array: "an array",
  integer: "an integer",
  number: "a number",
  string: "a string",
  boolean: "a boolean",
};

/** Return every problem found, as `$.path message` lines. Empty means valid. */
export function validate(schema: JsonSchema, value: unknown, path = "$"): string[] {
  if (schema.type !== undefined && !typeMatches(schema.type, value)) return [`${path} must be ${ARTICLE[schema.type]}`];
  if (schema.enum !== undefined && !schema.enum.includes(value as string | number)) {
    return [`${path} must be one of ${schema.enum.join(", ")}`];
  }
  const problems: string[] = [];
  if (schema.type === "object") {
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (record[key] === undefined) problems.push(`${path}.${key} is required`);
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (record[key] !== undefined) problems.push(...validate(sub, record[key], `${path}.${key}`));
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) if (!(key in (schema.properties ?? {}))) problems.push(`${path}.${key} is not allowed`);
    }
  }
  if (schema.type === "array" && schema.items !== undefined) {
    (value as unknown[]).forEach((item, i) => problems.push(...validate(schema.items as JsonSchema, item, `${path}[${i}]`)));
  }
  return problems;
}
