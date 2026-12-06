import { useState } from "react";
import { getHostComponents } from "./host-components";

/**
 * The Engine's `?` help icon (host `HelpTooltip`, capability API 1.851). Older hosts get a small `?` button that
 * shows the text below it on click or tap, so the help never disappears on phones or for keyboard users.
 */
export function LmHelp({ text, label, wide }: { text: string; label?: string; wide?: boolean }) {
  const [open, setOpen] = useState(false);
  const HostHelpTooltip = getHostComponents().HelpTooltip;
  if (HostHelpTooltip)
    return <HostHelpTooltip text={text} ariaLabel={label ? `About ${label}` : undefined} wide={wide} />;
  return (
    <span className="relative inline-flex">
      <button
        type="button"
        aria-label={label ? `About ${label}` : "About this setting"}
        aria-expanded={open}
        title={text}
        onClick={() => setOpen((value) => !value)}
        onBlur={() => setOpen(false)}
        className="inline-flex h-5 w-5 cursor-help items-center justify-center rounded-full border border-[var(--border)] text-[0.625rem] text-[var(--muted-foreground)]"
      >
        ?
      </button>
      {open ? (
        <span
          role="note"
          className={`absolute left-0 top-full z-20 mt-1 ${wide ? "w-80" : "w-64"} max-w-[80vw] rounded-md border border-[var(--border)] bg-[var(--popover)] p-2 text-xs text-[var(--popover-foreground)] shadow-md`}
        >
          {text}
        </span>
      ) : null}
    </span>
  );
}
