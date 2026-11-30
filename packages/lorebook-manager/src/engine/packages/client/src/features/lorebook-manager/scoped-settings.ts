import type {
  LmCompendium,
  LmPlacementSettings,
  LmSettings,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";
import { resolveCompendiumSettings } from "../../../../shared/src/features/agents/lorebook-manager/settings-helpers.js";
import { fetchCompendiums, fetchSettings, saveSettingsApi, updateCompendiumApi } from "./api";

/** Graph assignments belong to the open world; library assignments belong to global defaults. */
export async function saveScopedPlacement(
  defaults: LmSettings,
  compendium: LmCompendium | null,
  placement: LmPlacementSettings,
) {
  if (!compendium) {
    await saveSettingsApi({ placement, expectedRevision: defaults.revision });
    return;
  }
  const resolved = resolveCompendiumSettings(defaults, compendium.overrides);
  await updateCompendiumApi(compendium.id, {
    overrides: { world: { placement, sheets: resolved.sheets } },
    expectedRevision: compendium.revision,
  });
}

/** An actual entry move/delete affects every saved configuration referencing that shared entry. */
export async function updatePlacementReferences(
  transform: (placement: LmPlacementSettings) => LmPlacementSettings | null,
) {
  const failedScopes: string[] = [];
  const updateDefaults = async () => {
    const defaults = await fetchSettings();
    const next = transform(defaults.placement);
    if (next) await saveSettingsApi({ placement: next, expectedRevision: defaults.revision });
  };
  try {
    await updateDefaults().catch(updateDefaults);
  } catch {
    failedScopes.push("Global defaults");
  }
  let compendiums: LmCompendium[] = [];
  try {
    compendiums = await fetchCompendiums().catch(() => fetchCompendiums());
  } catch {
    failedScopes.push("Compendiums (could not load configurations)");
  }
  for (const compendium of compendiums) {
    if (!compendium.overrides.world) continue;
    const updateWorld = async (current: LmCompendium) => {
      const world = current.overrides.world;
      if (!world) return;
      const placement = transform(world.placement);
      if (placement)
        await updateCompendiumApi(current.id, {
          overrides: { world: { ...world, placement } },
          expectedRevision: current.revision,
        });
    };
    try {
      await updateWorld(compendium).catch(async () => {
        const current = (await fetchCompendiums()).find((item) => item.id === compendium.id);
        if (current) await updateWorld(current);
      });
    } catch {
      failedScopes.push(`${compendium.name} (${compendium.id})`);
    }
  }
  if (failedScopes.length > 0) {
    throw new Error(`Placement cleanup failed for: ${failedScopes.join(", ")}.`);
  }
}
