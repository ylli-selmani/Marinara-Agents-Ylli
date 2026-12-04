import { X } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { fetchForbidden, lmQueryKeys, unforbidName } from "./api";

/**
 * Review's Forbidden tab: the names Loresmith never suggests again in this Compendium (a card's Forbid), each
 * removable. Its empty and loading states follow the suggestion lists beside it.
 */
export function ForbiddenNames({ compendiumId }: { compendiumId: string }) {
  const queryClient = useQueryClient();
  const forbiddenQuery = useQuery({
    queryKey: lmQueryKeys.forbidden(compendiumId),
    queryFn: () => fetchForbidden(compendiumId),
  });
  const allowName = useMutation({
    mutationFn: (name: string) => unforbidName(compendiumId, name),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: lmQueryKeys.forbidden(compendiumId) });
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : "Could not allow the name again"),
  });

  if (forbiddenQuery.isPending) return null;
  if (forbiddenQuery.isError) {
    return (
      <div role="alert" className="rounded-lg border border-[var(--destructive)]/40 p-4 text-sm">
        Could not load forbidden names.
      </div>
    );
  }
  if (forbiddenQuery.data.length === 0) {
    return (
      <div className="rounded border border-[var(--border)] p-4 text-xs text-[var(--muted-foreground)]">
        Nothing forbidden. Forbid a suggested new entry to keep Loresmith from suggesting that name again in this
        Compendium.
      </div>
    );
  }
  return (
    <div className="space-y-2 text-xs">
      <p className="text-[var(--muted-foreground)]">
        Loresmith never suggests these names again in this Compendium. × allows one again.
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        {forbiddenQuery.data.map((name) => (
          <span
            key={name}
            className="inline-flex max-w-full items-center gap-1 rounded border border-[var(--border)] px-2 py-0.5"
          >
            <span className="min-w-0 break-words">{name}</span>
            <button
              type="button"
              disabled={allowName.isPending}
              aria-label={`Allow ${name} again`}
              title="Allow again"
              onClick={() => allowName.mutate(name)}
              className="relative shrink-0 text-[var(--muted-foreground)] after:absolute after:-inset-3 after:content-[''] hover:text-[var(--foreground)] disabled:opacity-50"
            >
              <X aria-hidden="true" size="0.7rem" />
            </button>
          </span>
        ))}
      </div>
    </div>
  );
}
