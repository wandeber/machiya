import { useId, type ReactNode } from "react";
import { Check, LoaderCircle } from "lucide-react";
import styles from "./office-settings.module.css";

type ToggleProps = {
  label: string;
  detail?: ReactNode;
  checked: boolean;
  onChange: (enabled: boolean) => void;
  disabled?: boolean;
};

export function SettingToggle({ label, detail, checked, onChange, disabled }: ToggleProps) {
  const id = useId();
  return <label className={styles.row} data-disabled={disabled || undefined}>
    <span><strong>{label}</strong>{detail && <small id={id}>{detail}</small>}</span>
    <input type="checkbox" className={styles.toggle} checked={checked} aria-label={label}
      aria-describedby={detail ? id : undefined} disabled={disabled} onChange={event => onChange(event.currentTarget.checked)} />
  </label>;
}

export function SaveStatus({ pending, saved, error }: { pending: boolean; saved: boolean; error?: string }) {
  return <span className={styles.status} data-error={!!error} role="status">
    {error || (pending ? <><LoaderCircle size={14} />Saving…</> : saved ? <><Check size={14} />Saved</> : null)}
  </span>;
}
