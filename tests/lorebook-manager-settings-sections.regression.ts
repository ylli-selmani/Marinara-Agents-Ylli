import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";
import * as helpers from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/settings-helpers.js";
import * as placement from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/placement.js";
import * as sheets from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/sheets.js";
import * as prompts from "../packages/lorebook-manager/src/engine/packages/shared/src/features/agents/lorebook-manager/prompts.js";
import {
  getSettings,
  saveSettings,
  type SaveSettingsInput,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/settings-store.js";
import type {
  LorebookManagerDocumentRecord,
  LorebookManagerDocumentStore,
} from "../packages/lorebook-manager/src/engine/packages/server/src/services/lorebook-manager/package-runtime.js";

function memoryDocuments(): LorebookManagerDocumentStore {
  const docs = new Map<string, LorebookManagerDocumentRecord>();
  return {
    async list(packageId, kind) {
      return [...docs.values()].filter((doc) => doc.packageId === packageId && doc.kind === kind);
    },
    async getById(packageId, id) {
      const doc = docs.get(id);
      return doc?.packageId === packageId ? doc : null;
    },
    async create(input) {
      const doc = { ...input, revision: 1 };
      docs.set(doc.id, doc);
      return doc;
    },
    async update(input) {
      const old = docs.get(input.id);
      if (!old || old.revision !== input.expectedRevision) return null;
      const doc = { ...old, ...input, revision: old.revision + 1 };
      docs.set(doc.id, doc);
      return doc;
    },
    async remove(_packageId, id) {
      return docs.delete(id);
    },
  };
}

type Element = { type: unknown; props: Record<string, unknown>; children: unknown[] };
const all = (node: Element): Element[] => [
  node,
  ...node.children.flatMap((child) =>
    child && typeof child === "object" && "props" in child ? all(child as Element) : [],
  ),
];
const find = (tree: Element, predicate: (node: Element) => boolean) => {
  const result = all(tree).find(predicate);
  assert.ok(result);
  return result;
};
const createElement = (type: unknown, props: Record<string, unknown>, ...children: unknown[]): Element => ({
  type,
  props: props ?? {},
  children: children.flat(Infinity),
});

function harness(section: "agent" | "world") {
  const states: unknown[] = [];
  let index = 0;
  let effects: Array<() => void> = [];
  let saved = helpers.defaultSettings();
  saved.revision = 8;
  saved.loresmith = { ...saved.loresmith, mode: "suggest", everyNTurns: 7, connectionId: "custom", readBehind: 2 };
  saved.recall = { ...saved.recall, tokenBudget: 4321 };
  saved.prompts = { loresmith: "custom prompt" };
  const writes: Array<Record<string, unknown>> = [];
  const react = {
    useRef(current: unknown) {
      const i = index++;
      if (!(i in states)) states[i] = { current };
      return states[i];
    },
    useState(initial: unknown) {
      const i = index++;
      if (!(i in states)) states[i] = typeof initial === "function" ? initial() : initial;
      return [
        states[i],
        (next: unknown) => {
          states[i] = typeof next === "function" ? next(states[i]) : next;
        },
      ];
    },
    useMemo: (compute: () => unknown) => compute(),
    useEffect: (effect: () => void) => effects.push(effect),
  };
  const dependencies: Record<string, unknown> = {
    react,
    "@tanstack/react-query": {
      useQuery: () => ({ data: saved }),
      useQueryClient: () => ({
        setQueryData: (_key: unknown, next: typeof saved) => {
          saved = next;
        },
        invalidateQueries() {},
      }),
    },
    "./api": {
      lmQueryKeys: { settings: ["settings"] },
      saveSettingsApi: async (input: Record<string, unknown>) => {
        writes.push(input);
        return { ...saved, revision: saved.revision + 1 };
      },
    },
    "./CategoriesFields": { CategoriesFields: "categories" },
    "./PlacementFields": { PlacementFields: "placement" },
    "./RecallFields": { RecallFields: "recall" },
    "./AgentFields": { LoresmithFields: "loresmith", ScribeWeaverFields: "scribe" },
    "./PromptFields": { PromptFields: "prompts" },
    "./useCompactViewport": { useCompactViewport: () => true },
    "./useFillHeight": { useFillHeight: () => undefined },
    "./host-components": { confirmWithHostOrBrowser: async () => true },
    "../../../../shared/src/features/agents/lorebook-manager/settings-helpers.js": helpers,
    "../../../../shared/src/features/agents/lorebook-manager/placement.js": placement,
    "../../../../shared/src/features/agents/lorebook-manager/sheets.js": sheets,
    "../../../../shared/src/features/agents/lorebook-manager/prompts.js": prompts,
    sonner: {
      toast: {
        success() {},
        error(message: string) {
          throw new Error(message);
        },
      },
    },
  };
  const module = { exports: {} as { SettingsPanel: (props: Record<string, unknown>) => Element } };
  const { code } = transformSync(
    readFileSync(
      "packages/lorebook-manager/src/engine/packages/client/src/features/lorebook-manager/SettingsPanel.tsx",
      "utf8",
    ),
    { loader: "tsx", format: "cjs", jsxFactory: "createElement", jsxFragment: '"fragment"' },
  );
  new Function("require", "module", "exports", "createElement", code)(
    (name: string) => dependencies[name] ?? {},
    module,
    module.exports,
    createElement,
  );
  const render = (tab = "loresmith") => {
    index = 0;
    effects = [];
    return module.exports.SettingsPanel({
      section,
      compendiums: [],
      tab,
      simulatePanel: createElement("simulation", {}),
    });
  };
  render();
  effects.forEach((effect) => effect());
  return { render, writes };
}
const click = async (node: Element) => {
  (node.props.onClick as () => void)();
  await Promise.resolve();
  await Promise.resolve();
};

async function main() {
  for (const section of ["agent", "world"] as const) {
    const h = harness(section);
    let tree = h.render("prompts");
    const tabs = all(tree).filter((node) => node.props.role === "tab");
    assert.deepEqual(
      tabs.map((node) => node.children[0]),
      section === "agent"
        ? ["Loresmith", "Scribe & Weaver", "Prompts", "Troubleshooting"]
        : ["Recall", "Categories", "Placement", "Loresmith", "Simulate"],
    );
    if (section === "world")
      assert.equal(tabs[0]!.props["aria-selected"], true, "unsupported agent tab falls back to Recall");
    assert.equal(
      tabs.filter((node) => node.props.tabIndex === 0).length,
      1,
      "only the selected tab is in the Tab sequence",
    );
    let focused = false;
    (tabs.at(-1)!.props.ref as (node: unknown) => void)({
      focus() {
        focused = true;
      },
    });
    (tabs[0]!.props.onKeyDown as (event: unknown) => void)({ key: "End", preventDefault() {} });
    assert.equal(focused, true, "End moves keyboard focus to the last available tab");
    tree = h.render();
    const fields = find(tree, (node) => node.type === "loresmith");
    assert.equal(fields.props.section, section);
    const change = fields.props.onChange as (key: string, value: unknown) => void;
    change("mode", "automatic");
    change("connectionId", "replacement");
    // Hidden field changes cannot leak into this section's save payload.
    tree = h.render();
    await click(find(tree, (node) => node.type === "button" && node.children.includes("Save settings")));
    assert.deepEqual(h.writes[0], {
      loresmith:
        section === "agent"
          ? {
              readBehind: 2,
              connectionId: "replacement",
              maxTokens: helpers.DEFAULT_LORESMITH_SETTINGS.maxTokens,
              temperature: helpers.DEFAULT_LORESMITH_SETTINGS.temperature,
            }
          : { mode: "automatic", everyNTurns: 7 },
      expectedRevision: 8,
    });

    const resetHarness = harness(section);
    tree = resetHarness.render();
    await click(
      find(
        tree,
        (node) =>
          node.type === "button" &&
          node.children.includes(section === "agent" ? "Reset agent settings" : "Reset world defaults"),
      ),
    );
    const reset = resetHarness.writes[0]!;
    assert.equal(reset.expectedRevision, 8);
    assert.deepEqual(
      Object.keys(reset).sort(),
      section === "agent"
        ? ["expectedRevision", "loresmith", "prompts", "scribe"]
        : ["expectedRevision", "loresmith", "placement", "recall", "sheets"],
    );
    assert.deepEqual(
      reset.loresmith,
      section === "agent"
        ? {
            readBehind: helpers.DEFAULT_LORESMITH_SETTINGS.readBehind,
            connectionId: helpers.DEFAULT_LORESMITH_SETTINGS.connectionId,
            maxTokens: helpers.DEFAULT_LORESMITH_SETTINGS.maxTokens,
            temperature: helpers.DEFAULT_LORESMITH_SETTINGS.temperature,
          }
        : {
            mode: helpers.DEFAULT_LORESMITH_SETTINGS.mode,
            everyNTurns: helpers.DEFAULT_LORESMITH_SETTINGS.everyNTurns,
          },
    );
    if (section === "agent")
      assert.ok(
        Object.values(reset.prompts as object).every((value) => value === null),
        "agent reset clears every edited prompt",
      );
    const docs = memoryDocuments();
    await saveSettings(docs, {
      recall: { tokenBudget: 4321 },
      loresmith: { mode: "suggest", everyNTurns: 7, connectionId: "keep-shared", readBehind: 2 },
      prompts: { loresmith: "keep prompt" },
    });
    const before = await getSettings(docs);
    const after = await saveSettings(docs, { ...reset, expectedRevision: before.revision } as SaveSettingsInput);
    if (section === "world") {
      assert.equal(
        after.loresmith.connectionId,
        "keep-shared",
        "resetting world defaults preserves the shared Loresmith connection",
      );
      assert.equal(after.loresmith.readBehind, 2);
      assert.deepEqual(after.prompts, before.prompts);
    } else {
      assert.equal(after.loresmith.mode, "suggest", "resetting agent settings preserves world Loresmith behavior");
      assert.equal(after.loresmith.everyNTurns, 7);
      assert.equal(after.recall.tokenBudget, 4321);
      assert.deepEqual(after.prompts, {});
    }
  }
  console.log("lorebook-manager-settings-sections.regression: all assertions passed");
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
