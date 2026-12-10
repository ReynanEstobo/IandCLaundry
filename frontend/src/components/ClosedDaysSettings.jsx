import { useEffect, useState } from "react";
import { Plus, Save, Trash2 } from "lucide-react";
import toast from "react-hot-toast";
import { supabase } from "../lib/supabase";
import LoadingButton from "./LoadingButton";
import InfoNote from "./InfoNote";
import useActiveBranches from "../hooks/useActiveBranches";

// Days a branch did not open or will not open. The forecast leaves them out of
// the history it learns from, so they are never treated as zero-order days,
// and gives no estimate for a closed future date.
export default function ClosedDaysSettings({ settingsId, initialClosures = [] }) {
  const branchNames = useActiveBranches() || [];
  const [closures, setClosures] = useState(Array.isArray(initialClosures) ? initialClosures : []);
  const [date, setDate] = useState("");
  const [branch, setBranch] = useState("all");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setClosures(Array.isArray(initialClosures) ? initialClosures : []);
  }, [initialClosures]);

  const addClosure = () => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      toast.error("Choose the date the branch is closed.");
      return;
    }
    if (closures.some((item) => item.date === date && item.branch === branch)) {
      toast.error("That closed day is already listed.");
      return;
    }
    const next = [...closures, { branch, date, reason: reason.trim() }]
      .sort((a, b) => a.date.localeCompare(b.date) || a.branch.localeCompare(b.branch));
    setClosures(next);
    setDate("");
    setReason("");
  };

  const removeClosure = (target) => {
    setClosures(closures.filter((item) => !(item.date === target.date && item.branch === target.branch)));
  };

  const save = async () => {
    if (!settingsId || saving) return;
    setSaving(true);
    try {
      const { error } = await supabase.from("settings").update({ branch_closures: closures }).eq("id", settingsId);
      if (error) throw error;
      toast.success("Closed days saved");
    } catch (error) {
      toast.error(error?.message || "Failed to save closed days");
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <div className="settings-row">
        <div className="settings-row-text">
          <label htmlFor="closed-day-date">Add a closed day</label>
          <p>Mark a day the branch did not open, or will not open, such as a holiday.</p>
        </div>
        <div className="settings-row-control closed-day-form">
          <input id="closed-day-date" className="form-control" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          <select className="form-control" aria-label="Branch" value={branch} onChange={(e) => setBranch(e.target.value)}>
            <option value="all">All branches</option>
            {branchNames.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
          <input className="form-control" type="text" maxLength={200} placeholder="Reason (optional)" aria-label="Reason" value={reason} onChange={(e) => setReason(e.target.value)} />
          <button type="button" className="btn btn-secondary" onClick={addClosure}><Plus size={15} /> Add</button>
        </div>
      </div>
      <div className="settings-row">
        <div className="settings-row-text">
          <span>Closed days</span>
          <p>{closures.length ? `${closures.length} listed` : "No closed days listed."}</p>
        </div>
        <div className="settings-row-control">
          {closures.length > 0 && (
            <ul className="closed-day-list">
              {closures.map((item) => (
                <li key={`${item.branch}|${item.date}`}>
                  <span><strong>{item.date}</strong> · {item.branch === "all" ? "All branches" : item.branch}{item.reason ? ` · ${item.reason}` : ""}</span>
                  <button type="button" className="btn btn-ghost" aria-label={`Remove closed day ${item.date}`} onClick={() => removeClosure(item)}><Trash2 size={14} /></button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <div className="settings-section-note">
        <InfoNote compact title="How the forecast uses closed days">
          A closed day is left out of the history the forecast learns from, so it is not counted as a day with zero orders. A closed future date gets no estimate and cannot be named the busiest day. A day that was open but has no recorded orders is treated as a missing record, not as zero orders.
        </InfoNote>
      </div>
      <footer className="settings-section-footer">
        <span>Saves the closed-day list on this tab only.</span>
        <LoadingButton className="btn btn-primary" loading={saving} loadingLabel="Saving…" onClick={save}>
          <Save size={15} /> Save closed days
        </LoadingButton>
      </footer>
    </>
  );
}
