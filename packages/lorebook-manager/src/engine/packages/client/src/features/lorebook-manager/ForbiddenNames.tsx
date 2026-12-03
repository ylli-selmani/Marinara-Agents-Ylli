import { X } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { fetchForbidden, lmQueryKeys, unforbidName } from "./api";

/** The names Loresmith never suggests again in this Compendium (Review's Forbid), each removable. */
export function ForbiddenNames({ compendiumId, enabled }: { compendiumId: string; enabled: boolean }) {
  const queryClient = useQueryClient();
  const forbiddenQuery = useQuery({
    queryKey: lmQueryKeys.forbidden(compendiumId),
    queryFn: () => fetchForbidden(compendiumId),
    enabled,
  });
  const allowName = useMutation({
    mutationFn: (name: string) => unforbidName(compendiumId, name),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: lmQueryKeys.forbidden(compendiumId) });
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : "Could not allow the name again"),
  });

  return (
    <div className="mt-3 space-y-2 border-t border-[var(--border)] pt-3">
      <h3 className="font-medium">Forbidden names</h3>
      {forbiddenQuery.isPending ? (
        <p className="text-[var(--muted-foreground)]">Loading forbidden names…</p>
      ) : forbiddenQuery.isError ? (
        <p role="alert" className="text-[var(--muted-foreground)]">
          Could not load forbidden names.
        </p>
      ) : forbiddenQuery.data.length === 0 ? (
        <p className="text-[var(--muted-foreground)]">
          Nothing forbidden. Forbid a suggested entry in Review to keep Loresmith from suggesting it again.
        </p>
      ) : (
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
      )}
    </div>
  );
}
