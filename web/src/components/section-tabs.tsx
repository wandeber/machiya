import type { ReactNode } from "react";

type Tab<T> = { value: T; label: ReactNode };

// One visible panel per list. Roving focus keeps tab navigation independent of
// the number of tabs and gives keyboard and pointer users the same selection.
export function SectionTabs<T extends string>({ id, label, options, value, onChange, className }: {
  id: string;
  label: string;
  options: readonly Tab<T>[];
  value: T;
  onChange: (value: T) => void;
  className?: string;
}) {
  return <div role="tablist" aria-label={label} className={"section-tabs " + (className ?? "")}>
    {options.map((option, index) => <button type="button" key={option.value}
      role="tab" id={id + "-" + option.value} aria-controls={id + "-panel"}
      tabIndex={value === option.value ? 0 : -1} aria-selected={value === option.value}
      onClick={() => onChange(option.value)}
      onKeyDown={event => {
        if (event.altKey || event.metaKey || event.ctrlKey) return;
        const next = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1
          : event.key === "ArrowRight" ? (index + 1) % options.length
          : event.key === "ArrowLeft" ? (index + options.length - 1) % options.length : undefined;
        if (next === undefined) return;
        event.preventDefault();
        event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
        onChange(options[next].value);
      }}>{option.label}</button>)}
  </div>;
}
