import { useState } from 'react';

/** A destructive action behind a second, explicit click ("Cancel run" → "Confirm cancel" / "Keep"). */
export function ConfirmButton({
  label, confirmLabel, keepLabel = 'Keep', pending = false, onConfirm,
}: { label: string; confirmLabel: string; keepLabel?: string; pending?: boolean; onConfirm: () => void }) {
  const [asking, setAsking] = useState(false);
  if (!asking)
    return (
      <button type="button" className="danger" onClick={() => setAsking(true)}>
        {label}
      </button>
    );
  return (
    <span className="row" role="group" aria-label={label}>
      <button
        type="button"
        className="danger"
        disabled={pending}
        onClick={() => {
          onConfirm();
          setAsking(false);
        }}
      >
        {confirmLabel}
      </button>
      <button type="button" onClick={() => setAsking(false)}>
        {keepLabel}
      </button>
    </span>
  );
}
