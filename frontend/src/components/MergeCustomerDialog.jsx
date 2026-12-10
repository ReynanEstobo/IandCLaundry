import { useEffect, useState } from "react";
import { GitMerge, X } from "lucide-react";
import toast from "react-hot-toast";
import LoadingButton from "./LoadingButton";
import InfoNote from "./InfoNote";
import useEscapeToClose from "./useEscapeToClose";
import { getCustomersPage, mergeCustomerRecords } from "../services/api/operationsApi";

// Administrator only. Opened from a customer's row: that customer is one of
// the two records. The administrator finds the other record, chooses which
// one to keep, and gives a reason. The orders and rewards of the other record
// move to the kept one, and the other record is archived as merged.
export default function MergeCustomerDialog({ customer, onClose, onMerged }) {
  const [search, setSearch] = useState("");
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [other, setOther] = useState(null);
  const [keepId, setKeepId] = useState("");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  useEscapeToClose(Boolean(customer), onClose);

  useEffect(() => {
    const term = search.trim();
    if (term.length < 2) {
      setResults([]);
      return undefined;
    }
    let active = true;
    const timer = window.setTimeout(async () => {
      setSearching(true);
      try {
        const result = await getCustomersPage({ page: 0, pageSize: 8, search: term });
        if (active) setResults((result.data || []).filter((item) => item.id !== customer.id));
      } catch {
        if (active) setResults([]);
      } finally {
        if (active) setSearching(false);
      }
    }, 300);
    return () => { active = false; window.clearTimeout(timer); };
  }, [search, customer.id]);

  const choose = (item) => {
    setOther(item);
    setKeepId(item.id);
    setResults([]);
    setSearch("");
  };

  const keep = keepId === customer.id ? customer : other;
  const remove = keepId === customer.id ? other : customer;

  const submit = async (event) => {
    event.preventDefault();
    if (!other || !keep || !remove) return toast.error("Choose the other customer record.");
    if (!reason.trim()) return toast.error("Enter the reason for the merge.");
    setSaving(true);
    try {
      await mergeCustomerRecords(keep.id, remove.id, reason.trim());
      toast.success(`${remove.name} was merged into ${keep.name}`);
      onMerged?.();
      onClose();
    } catch (error) {
      toast.error(error.message || "Unable to merge the customer records.");
    } finally {
      setSaving(false);
    }
  };

  const recordLabel = (item) => `${item.name} · ${item.phone}${item.email ? ` · ${item.email}` : ""}${item.branch ? ` · ${item.branch}` : ""}`;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="merge-customer-title" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 620 }}>
        <div className="modal-header">
          <div>
            <h3 id="merge-customer-title" style={{ display: "flex", alignItems: "center", gap: 8 }}><GitMerge size={20} /> Merge duplicate customer</h3>
            <p style={{ margin: "4px 0 0", color: "var(--text-muted)", fontSize: 13 }}>{recordLabel(customer)}</p>
          </div>
          <button type="button" className="btn-icon" onClick={onClose} aria-label="Close merge customer"><X size={20} /></button>
        </div>
        <form onSubmit={submit}>
          <div className="modal-body" style={{ display: "grid", gap: 14 }}>
            {!other ? (
              <div className="form-group">
                <label htmlFor="merge-customer-search">Find the other record of this customer</label>
                <input id="merge-customer-search" className="form-control" autoComplete="off" value={search}
                  placeholder="Search by name or phone number" onChange={(e) => setSearch(e.target.value)} />
                {searching && <span className="form-hint">Searching…</span>}
                {results.length > 0 && (
                  <ul className="merge-customer-results">
                    {results.map((item) => (
                      <li key={item.id}><button type="button" onClick={() => choose(item)}>{recordLabel(item)}</button></li>
                    ))}
                  </ul>
                )}
                {!searching && search.trim().length >= 2 && !results.length && <span className="form-hint">No other customer matches.</span>}
              </div>
            ) : (
              <fieldset className="form-group merge-customer-choice">
                <legend>Which record should be kept?</legend>
                {[other, customer].map((item) => (
                  <label key={item.id} className="merge-customer-option">
                    <input type="radio" name="merge-keep" value={item.id} checked={keepId === item.id} onChange={() => setKeepId(item.id)} />
                    <span>{recordLabel(item)}</span>
                  </label>
                ))}
                <button type="button" className="btn btn-sm btn-secondary" onClick={() => { setOther(null); setKeepId(""); }}>Choose a different record</button>
              </fieldset>
            )}
            {other && (
              <>
                <InfoNote compact tone="warning" title="What the merge does">
                  The orders, loyalty rewards and branch history of <strong>{remove.name} ({remove.phone})</strong> move to <strong>{keep.name} ({keep.phone})</strong>. The kept record keeps its name and phone number; an empty email or address is filled from the other record. The other record is archived as merged and cannot be restored. Both records and your reason are saved in the Audit Log.
                </InfoNote>
                <div className="form-group">
                  <label htmlFor="merge-customer-reason">Reason for the merge *</label>
                  <textarea id="merge-customer-reason" className="form-control" rows={2} maxLength={500} required value={reason}
                    placeholder="For example: same customer registered again with a new number"
                    onChange={(e) => setReason(e.target.value)} />
                </div>
              </>
            )}
          </div>
          <div className="modal-footer">
            <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
            <LoadingButton type="submit" className="btn btn-primary" loading={saving} loadingLabel="Merging…" disabled={!other || !reason.trim()}>
              Merge records
            </LoadingButton>
          </div>
        </form>
      </div>
    </div>
  );
}
