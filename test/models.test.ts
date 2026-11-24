import { expect, test } from "bun:test";
import { displayName, parseCatalog, toModelInfo } from "../src/catalog";
import { effortValue, modelLister, optionList, resolveModel } from "../src/models";

const CATALOG = {
  data: [
    {
      providerID: "cpa",
      modelID: "glm-5.3",
      name: "GLM 5.3",
      capabilities: { input: ["text", "image"] },
      variants: [{ id: "low" }, { id: "high" }],
      limit: { context: 128000, output: 16000 },
    },
    { providerID: "opencode", modelID: "big-pickle", capabilities: { input: ["text"] }, variants: [] },
    { modelID: "broken" },
  ],
};

test("parseCatalog reads context, output, images and variants", () => {
  const c = parseCatalog(CATALOG);
  expect([...c.keys()]).toEqual(["cpa/glm-5.3", "opencode/big-pickle"]);
  expect(c.get("cpa/glm-5.3")).toEqual({
    name: "GLM 5.3",
    contextWindow: 128000,
    maxOutputTokens: 16000,
    input: ["text", "image"],
    efforts: ["low", "high"],
  });
  expect(parseCatalog(undefined).size).toBe(0);
});

test("toModelInfo falls back when the catalog has nothing", () => {
  expect(toModelInfo("cpa/glm-5.3", "cpa/GLM 5.3", parseCatalog(CATALOG).get("cpa/glm-5.3"))).toEqual({
    id: "cpa/glm-5.3",
    name: "GLM 5.3",
    contextWindow: 128000,
    maxOutputTokens: 16000,
    input: ["text", "image"],
    reasoning: true,
    efforts: ["low", "high"],
  });
  expect(toModelInfo("x/y", "x/Why", undefined)).toEqual({
    id: "x/y",
    name: "Why",
    contextWindow: 200000,
    maxOutputTokens: 32000,
    input: ["text", "image"],
    reasoning: false,
  });
  expect(displayName("x/y", "Plain", undefined)).toBe("Plain");
});

test("resolveModel takes an exact id or the single provider that ends in it", () => {
  const all = ["cpa/glm", "a/same", "b/same"];
  expect(resolveModel("cpa/glm", all)).toBe("cpa/glm");
  expect(resolveModel("glm", all)).toBe("cpa/glm");
  expect(resolveModel("same", all)).toBeUndefined();
  expect(resolveModel("nope", all)).toBeUndefined();
});

test("effortValue maps an unset effort to default and ignores unlisted ones", () => {
  expect(effortValue({}, ["low", "default"])).toBe("default");
  expect(effortValue({ effort: "low" }, ["low", "default"])).toBe("low");
  expect(effortValue({ effort: "max" }, ["low", "default"])).toBeUndefined();
  expect(effortValue({ effort: "low" }, [])).toBeUndefined();
});

test("optionList flattens grouped options", () => {
  const opts = [{ id: "model", options: [{ options: [{ value: "a", name: "A" }] }, { value: "b" }] }];
  expect(optionList(opts, "model")).toEqual([{ value: "a", name: "A" }, { value: "b" }]);
  expect(optionList(undefined, "model")).toEqual([]);
});

test("modelLister merges ACP's list with the catalog and caches it", async () => {
  let acp = 0;
  const list = modelLister(
    async () => {
      acp++;
      return [{ value: "cpa/glm-5.3", name: "cpa/GLM" }, { value: "x/y" }];
    },
    async () => parseCatalog(CATALOG),
  );
  const first = await list();
  expect(first.map((m) => [m.id, m.name, m.contextWindow])).toEqual([
    ["cpa/glm-5.3", "GLM 5.3", 128000],
    ["x/y", "x/y", 200000],
  ]);
  await list();
  expect(acp).toBe(1);
});
