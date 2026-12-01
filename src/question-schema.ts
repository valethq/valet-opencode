type ObjectValue = Record<string, unknown>;
type Answer = string | number | boolean | string[];
type Choice = { const: string; title?: string; description?: string };
type Choices = { enum?: string[]; oneOf?: Choice[] };
type Field = {
  type: "string" | "number" | "integer" | "boolean" | "array";
  title?: string;
  description?: string;
  default?: Answer;
  format?: string;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  items?: { type?: "string"; enum?: string[]; anyOf?: Choice[] };
} & Choices;

export interface QuestionSchema {
  type: "object";
  properties: Record<string, Field>;
  required?: string[];
}

const plain = (v: unknown): v is ObjectValue =>
  v !== null && typeof v === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const text = (v: unknown): v is string => typeof v === "string";
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const count = (v: unknown): v is number => finite(v) && Number.isSafeInteger(v) && v >= 0;
const keysIn = (obj: ObjectValue, keys: string[]) => Object.keys(obj).every((key) => keys.includes(key));
const unique = (values: string[]) => new Set(values).size === values.length;
const safeKey = (key: string) => !["__proto__", "prototype", "constructor"].includes(key);
const formats = ["date", "date-time", "email", "uri"];

function bounds(low: unknown, high: unknown, valid: (v: unknown) => v is number): boolean {
  return (
    (low === undefined || valid(low)) &&
    (high === undefined || valid(high)) &&
    (low === undefined || high === undefined || low <= high)
  );
}

function optionsValid(list: unknown, named: boolean): boolean {
  if (!Array.isArray(list) || list.length === 0) return false;
  const values: string[] = [];
  for (const item of list) {
    if (named) {
      if (
        !plain(item) ||
        !keysIn(item, ["const", "title", "description"]) ||
        !text(item.const) ||
        (item.title !== undefined && !text(item.title)) ||
        (item.description !== undefined && !text(item.description))
      )
        return false;
      values.push(item.const);
    } else {
      if (!text(item)) return false;
      values.push(item);
    }
  }
  return unique(values);
}

// Accept literal patterns and anchored repetitions of one character class. More complex provider patterns
// would require a regex engine with guaranteed bounded execution.
function safePattern(value: unknown): value is string {
  if (!text(value) || value.length > 128) return false;
  if (/^\^?[A-Za-z0-9 _-]+\$?$/.test(value)) return true;
  if (!/^\^(?:\\[dws]|\[\^?[A-Za-z0-9 _-]+\])(?:[+*?]|\{\d{1,4}(?:,\d{0,4})?\})?\$?$/.test(value))
    return false;
  try {
    new RegExp(value, "u");
    return true;
  } catch {
    return false;
  }
}

function validDate(s: string): boolean {
  if (!/^\d{4}-\d\d-\d\d$/.test(s)) return false;
  const d = new Date(s);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function matchesFormat(s: string, format: string | undefined): boolean {
  if (format === "date") return validDate(s);
  if (format === "date-time") {
    return (
      validDate(s.slice(0, 10)) &&
      /^.{10}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.test(s)
    );
  }
  if (format === "email") return /^[^\s@]+@[^\s@]+$/.test(s);
  if (format === "uri") return !/\s/.test(s) && URL.canParse(s);
  return true;
}

function inRange(n: number, min?: number, max?: number): boolean {
  return (min === undefined || min <= n) && (max === undefined || n <= max);
}

function validValue(field: Field, value: unknown): value is Answer {
  switch (field.type) {
    case "string":
      return (
        text(value) &&
        (!field.enum || field.enum.includes(value)) &&
        (!field.oneOf || field.oneOf.some((choice) => choice.const === value)) &&
        inRange([...value].length, field.minLength, field.maxLength) &&
        matchesFormat(value, field.format) &&
        (!field.pattern || new RegExp(field.pattern, "u").test(value))
      );
    case "number":
    case "integer":
      return (
        finite(value) &&
        (field.type !== "integer" || Number.isInteger(value)) &&
        inRange(value, field.minimum, field.maximum)
      );
    case "boolean":
      return typeof value === "boolean";
    case "array": {
      const allowed = field.items?.enum ?? field.items?.anyOf?.map((choice) => choice.const) ?? [];
      return (
        Array.isArray(value) &&
        inRange(value.length, field.minItems, field.maxItems) &&
        value.every((v) => text(v) && allowed.includes(v)) &&
        unique(value)
      );
    }
  }
}

function isField(v: unknown): v is Field {
  if (
    !plain(v) ||
    (v.title !== undefined && !text(v.title)) ||
    (v.description !== undefined && !text(v.description))
  )
    return false;
  const keys = ["type", "title", "description", "default"];
  switch (v.type) {
    case "string":
      if (
        !keysIn(v, [...keys, "enum", "oneOf", "format", "pattern", "minLength", "maxLength"]) ||
        !bounds(v.minLength, v.maxLength, count) ||
        (v.enum !== undefined && (v.oneOf !== undefined || !optionsValid(v.enum, false))) ||
        (v.oneOf !== undefined && !optionsValid(v.oneOf, true)) ||
        (v.pattern !== undefined && !safePattern(v.pattern)) ||
        (v.format !== undefined && (!text(v.format) || !formats.includes(v.format)))
      )
        return false;
      break;
    case "number":
    case "integer":
      if (!keysIn(v, [...keys, "minimum", "maximum"]) || !bounds(v.minimum, v.maximum, finite)) return false;
      break;
    case "boolean":
      if (!keysIn(v, keys)) return false;
      break;
    case "array": {
      const items = v.items;
      if (
        !keysIn(v, [...keys, "items", "minItems", "maxItems"]) ||
        !bounds(v.minItems, v.maxItems, count) ||
        !plain(items) ||
        !keysIn(items, ["type", "enum", "anyOf"]) ||
        (items.type !== undefined && items.type !== "string") ||
        (items.anyOf !== undefined && items.enum !== undefined) ||
        !optionsValid(items.anyOf ?? items.enum, items.anyOf !== undefined)
      )
        return false;
      break;
    }
    default:
      return false;
  }
  return v.default === undefined || validValue(v as Field, v.default);
}

export function parseQuestionSchema(input: unknown): QuestionSchema | undefined {
  if (
    !plain(input) ||
    input.type !== "object" ||
    !plain(input.properties) ||
    !keysIn(input, [
      "type",
      "properties",
      "required",
      "additionalProperties",
      "$schema",
      "title",
      "description",
    ]) ||
    (input.additionalProperties !== undefined && input.additionalProperties !== false) ||
    ["title", "description", "$schema"].some((k) => input[k] !== undefined && !text(input[k]))
  )
    return;
  const props = input.properties;
  if (!Object.entries(props).every(([key, field]) => safeKey(key) && isField(field))) return;
  if (
    input.required !== undefined &&
    (!Array.isArray(input.required) ||
      !input.required.every((k) => text(k) && Object.hasOwn(props, k)) ||
      !unique(input.required))
  )
    return;
  return input as unknown as QuestionSchema;
}

export function validAnswers(schema: QuestionSchema, input: unknown): input is Record<string, Answer> {
  if (!plain(input) || !(schema.required ?? []).every((k) => Object.hasOwn(input, k))) return false;
  return Object.entries(input).every(([key, value]) => {
    if (!Object.hasOwn(schema.properties, key)) return false;
    const field = schema.properties[key];
    return field !== undefined && validValue(field, value);
  });
}
