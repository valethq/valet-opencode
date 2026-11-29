import { describe, expect, test } from "bun:test";
import { parseQuestionSchema, validAnswers } from "../src/question-schema";

const schemaFor = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
});
const choices = [
  { const: "local", title: "Use a saved place" },
  { const: "other", title: "Tell me a city", description: "Enter a city name." },
];

describe("ACP form questions", () => {
  test("keeps the wire form and accepts selected values and independent custom text", () => {
    const raw = schemaFor({
      q0: { type: "string", title: "Weather", description: "Which location?", oneOf: choices },
      q0_custom: { type: "string", title: "Weather (other)", description: "Type your own answer" },
    });
    const schema = parseQuestionSchema(raw);
    expect(Object.is(schema, raw)).toBe(true);
    if (!schema) throw Error("schema rejected");
    expect(validAnswers(schema, { q0: "local" })).toBe(true);
    expect(validAnswers(schema, { q0_custom: "Chicago" })).toBe(true);
    expect(validAnswers(schema, { q0: "Use a saved place" })).toBe(false);
    expect(validAnswers(schema, { q0: ["other"] })).toBe(false);
    expect(validAnswers(schema, { extra: true })).toBe(false);
  });

  test("checks required values, typed answers, bounds, defaults, and multi-select", () => {
    const schema = parseQuestionSchema(
      schemaFor(
        {
          list: { type: "array", items: { anyOf: choices }, minItems: 1, maxItems: 2, default: ["local"] },
          choice: { type: "string", enum: ["one", "two"] },
          count: { type: "integer", minimum: 0, maximum: 2 },
          weight: { type: "number", minimum: -2.5, maximum: 2.5 },
          now: { type: "boolean", default: false },
          short: { type: "string", minLength: 1, maxLength: 1 },
        },
        ["list", "count", "now"],
      ),
    );
    if (!schema) throw Error("schema rejected");
    const good = { list: ["local", "other"], count: 0, now: false, choice: "one", weight: 2.5, short: "😀" };
    expect(validAnswers(schema, good)).toBe(true);
    expect(validAnswers(schema, { list: [], now: false, count: 1 })).toBe(false);
    expect(validAnswers(schema, { list: ["other", "other"], count: 1, now: false })).toBe(false);
    expect(validAnswers(schema, { list: ["other"], now: false })).toBe(false);
    for (const patch of [
      { count: 1.1 },
      { count: "1" },
      { weight: Infinity },
      { count: 4 },
      { now: "false" },
      { short: "ab" },
    ])
      expect(validAnswers(schema, { ...good, ...patch })).toBe(false);
  });

  test("checks supported text formats and bounded simple patterns", () => {
    const s = parseQuestionSchema(
      schemaFor({
        zip: { type: "string", pattern: "^[0-9]{5}$" },
        date: { type: "string", format: "date" },
        time: { type: "string", format: "date-time" },
        url: { type: "string", format: "uri" },
        email: { type: "string", format: "email" },
      }),
    );
    if (!s) throw Error("schema rejected");
    expect(
      validAnswers(s, {
        zip: "60601",
        date: "2024-02-29",
        time: "2024-02-29T14:00:00Z",
        url: "https://example.org/a",
        email: "me@example.org",
      }),
    ).toBe(true);
    for (const bad of [
      { zip: "6060a" },
      { date: "2025-02-29" },
      { time: "2025-02-31T15:00:00Z" },
      { url: "no scheme" },
      { email: "invalid" },
    ])
      expect(validAnswers(s, bad)).toBe(false);
  });

  test("declines malformed or unsupported forms before asking", () => {
    for (const bad of [
      { type: "object", properties: [] },
      schemaFor({}, "bad" as unknown as string[]),
      schemaFor({}, ["unknown"]),
      schemaFor({ x: { type: "object" } }),
      schemaFor({ x: { type: "string", minLength: -1 } }),
      schemaFor({ x: { type: "integer", minimum: 10, maximum: 1 } }),
      schemaFor({ x: { type: "array", items: { anyOf: [] } } }),
      schemaFor({ x: { type: "string", pattern: "(a+)+$" } }),
      schemaFor({ x: { type: "string", enum: ["a", "a"] } }),
      schemaFor({ x: { type: "string", enum: ["a"], default: "b" } }),
      schemaFor({ x: { type: "boolean", const: true } }),
      schemaFor({ x: { type: "array", items: { enum: ["a"] }, default: ["b"] } }),
      JSON.parse('{"type":"object","properties":{"__proto__":{"type":"boolean"}}}'),
    ])
      expect(parseQuestionSchema(bad)).toBeUndefined();
    const s = parseQuestionSchema(schemaFor({ x: { type: "boolean" } }));
    if (!s) throw Error("schema rejected");
    expect(validAnswers(s, JSON.parse('{"constructor":true}'))).toBe(false);
  });
});
