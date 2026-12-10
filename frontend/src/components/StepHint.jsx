import { useId, useState } from "react";
import { Info } from "lucide-react";

// A short "1. … → 2. … → 3. …" line at the top of a staff dialog, so the
// order of the steps is clear at a glance.
export function StepHint({ steps = [] }) {
  return (
    <ol className="step-hint" aria-label="Steps">
      {steps.map((step, index) => (
        <li key={step}><span className="step-hint__number">{index + 1}</span>{step}</li>
      ))}
    </ol>
  );
}

// An "i" button that shows a longer explanation only when asked for. The
// explanation is not needed to complete the dialog.
export function InfoToggle({ label = "More information", children }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="info-toggle">
      <button type="button" className="info-toggle__button" aria-expanded={open} aria-controls={id} onClick={() => setOpen((value) => !value)}>
        <Info size={15} aria-hidden="true" /> {label}
      </button>
      {open && <div id={id} className="info-toggle__text" role="note">{children}</div>}
    </div>
  );
}
