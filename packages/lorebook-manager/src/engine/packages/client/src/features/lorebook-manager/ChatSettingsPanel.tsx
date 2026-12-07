import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { LoresmithActivity } from "./LoresmithActivity";
import { LmSelect } from "./LmSelect";
import { fetchChatCompendiumBinding, fetchCompendiums, lmQueryKeys, setChatCompendiumBindingApi } from "./api";
import type { CapabilityProps } from "./types";

const NO_COMPENDIUM_VALUE = "";

export function ChatSettingsPanel({ props }: { props: CapabilityProps }) {
  const chatId = props.chatId ?? null;
  const queryClient = useQueryClient();
  const [savingBinding, setSavingBinding] = useState(false);

  const compendiumsQuery = useQuery({
    queryKey: lmQueryKeys.compendiums,
    queryFn: fetchCompendiums,
    enabled: Boolean(chatId),
  });
  const bindingQuery = useQuery({
    queryKey: lmQueryKeys.chatBinding(chatId ?? ""),
    queryFn: () => fetchChatCompendiumBinding(chatId!),
    enabled: Boolean(chatId),
  });

  if (!chatId) return null;

  const compendiums = compendiumsQuery.data ?? [];
  const bindingReady = bindingQuery.data !== undefined;
  const currentCompendiumId = bindingQuery.data?.compendiumId ?? NO_COMPENDIUM_VALUE;
  const options = !bindingReady
    ? [
        {
          value: NO_COMPENDIUM_VALUE,
          label: bindingQuery.isError ? "Could not load binding" : "Loading binding…",
        },
      ]
    : [
        { value: NO_COMPENDIUM_VALUE, label: "None (Engine lorebook scan)" },
        ...compendiums.map((comp) => ({
          value: comp.id,
          label: comp.name,
          description: `${comp.lorebookIds.length} lorebook${comp.lorebookIds.length === 1 ? "" : "s"} · ${comp.characterIds.length} card${comp.characterIds.length === 1 ? "" : "s"}`,
        })),
      ];

  const handleBindingChange = async (nextValue: string) => {
    setSavingBinding(true);
    try {
      const nextId = nextValue.trim() || null;
      const updated = await setChatCompendiumBindingApi(chatId, nextId);
      queryClient.setQueryData(lmQueryKeys.chatBinding(chatId), updated);
      void queryClient.invalidateQueries({ queryKey: lmQueryKeys.loresmithBackfill(chatId) });
      void queryClient.invalidateQueries({ queryKey: lmQueryKeys.graphRoot });
      // The open plans list the bound chats.
      void queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "node-tool-plan"] });
      void queryClient.invalidateQueries({ queryKey: ["lorebook-manager", "scribe-fill-plan"] });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update chat Compendium");
    } finally {
      setSavingBinding(false);
    }
  };

  return (
    <div className="space-y-2 rounded-lg border border-[var(--border)] bg-[var(--card)]/40 p-2.5 text-xs">
      <div className="space-y-1">
        <span className="block text-[0.6875rem] font-medium text-[var(--muted-foreground)]">Compendium</span>
        <LmSelect
          label="Compendium for this chat"
          value={currentCompendiumId}
          options={options}
          disabled={savingBinding || compendiumsQuery.isLoading || !bindingReady}
          onChange={(next) => void handleBindingChange(next)}
          className="mari-chrome-field h-8 w-full rounded px-2 text-xs"
        />
        {bindingQuery.data?.inheritedFromChatId ? (
          <p className="text-[0.6875rem] text-[var(--muted-foreground)]">Inherited from parent chat</p>
        ) : null}
      </div>
      <LoresmithActivity chatId={chatId} title="Loresmith" showBackfill />
    </div>
  );
}
