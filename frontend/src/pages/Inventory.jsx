import {
  AlertTriangle,
  Edit2,
  Package,
  Plus,
  RefreshCw,
  Trash2,
  TrendingDown,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import useEscapeToClose from "../components/useEscapeToClose";
import toast from "react-hot-toast";
import { useAuth } from "../context/AuthContext";
import { supabase } from "../lib/supabase";
import { useRealtime } from "../lib/useRealtime";
import { predictInventoryDaysLeft } from "../utils/inventoryForecast";
import { loadInventoryForecastHistory } from "../services/inventoryForecastHistory";
import { correctInventoryStock, createBranchInventoryItem, getInventoryPage, restockBranchInventory } from "../services/api/operationsApi";
import { useShowPageLoader, InlineSkeleton, PageError, PageLoader } from "../components/AsyncState";
import RowActionsMenu from "../components/RowActionsMenu";
import ConfirmDialog from "../components/ConfirmDialog";
import LoadingButton from "../components/LoadingButton";
import InfoNote from "../components/InfoNote";
import { useSearchPending, SearchStatusIcon, useChangedRows, DataTable, EmptyState, SortableHeader, TableToolbar, useSortableRows } from "../components/DataView";
import Pagination from "../components/Pagination";
import useActiveBranches from "../hooks/useActiveBranches";
import { isCountableUnit, stockStep, wholeNumberProblem } from "../utils/inventoryUnits";

const UNIT_OPTIONS = [
  ["pcs", "Pieces"], ["kg", "Kilograms"], ["L", "Liters"], ["mL", "Milliliters"],
  ["g", "Grams"], ["packs", "Packs"], ["bottles", "Bottles"], ["sachets", "Sachets"],
];
const unitLabel = (unit) => UNIT_OPTIONS.find(([value]) => value === unit)?.[1] || unit;

export default function Inventory() {
  const branchNames = useActiveBranches();
  const { role, branch } = useAuth();
  const isAdmin = role === "admin";
  const [items, setItems] = useState([]);
  const [usageLogs, setUsageLogs] = useState([]);
  const [serviceRecipes, setServiceRecipes] = useState([]);
  const [serviceAddonConfigs, setServiceAddonConfigs] = useState([]);
  const [serviceOrderItems, setServiceOrderItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const showPageLoader = useShowPageLoader(loading);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [showModal, setShowModal] = useState(false);
  const [showRestock, setShowRestock] = useState(null);
  const [itemToDelete, setItemToDelete] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [savingItem, setSavingItem] = useState(false);
  const [restocking, setRestocking] = useState(false);
  const [editing, setEditing] = useState(null);
  const [stockReason, setStockReason] = useState("");
  const [editBaseline, setEditBaseline] = useState(null);
  const [search, setSearch] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [branchFilter, setBranchFilter] = useState(
    role === "staff" ? branch : "all",
  );
  const [page, setPage] = useState(0);
  const PAGE_SIZE = 25;
  const [totalCount, setTotalCount] = useState(0);
  const totalPages = Math.ceil(totalCount / PAGE_SIZE);
  const [restockQty, setRestockQty] = useState("");
  const [restockCost, setRestockCost] = useState("");
  const [initialCost, setInitialCost] = useState("");

  const [form, setForm] = useState({
    name: "",
    branch: branchNames[0] || "",
    unit: "pcs",
    current_stock: "",
    minimum_stock: "",
    cost_per_unit: "",
  });
  // Fields an administrator changed while editing an existing item.
  const editedStock = parseFloat(form.current_stock);
  const branchChanged = Boolean(editing) && isAdmin && form.branch !== editBaseline?.branch;
  const unitChanged = Boolean(editing) && isAdmin && form.unit !== editBaseline?.unit;
  const stockChanged = Boolean(editing) && isAdmin && Number.isFinite(editedStock) && editedStock !== Number(editBaseline?.current_stock);

  const loadData = useCallback(async (background = false) => {
    if (!background) {
      setLoading(true);
      setLoadError("");
    } else setRefreshing(true);
    try {
      const [itemsRes, addonsRes] = await Promise.all([
        getInventoryPage({ page, pageSize: PAGE_SIZE, branch: branchFilter, search: searchQuery }),
        supabase.from("service_addon_items").select("inventory_item_id, service_type_id, branch_id, is_active").eq("is_active", true),
      ]);
      if (addonsRes.error) throw addonsRes.error;
      const pageItems = itemsRes.data || [];
      // Forecast history is read per branch of the items on this page.
      const history = await loadInventoryForecastHistory(pageItems);
      setItems(pageItems);
      setTotalCount(Number(itemsRes.count || 0));
      setUsageLogs(history.usageLogs);
      setServiceRecipes(history.serviceRecipes);
      setServiceAddonConfigs(addonsRes.data || []);
      setServiceOrderItems(history.serviceOrderItems);
    } catch (error) {
      if (!background) setLoadError(error.message || "Unable to load inventory data.");
      else console.error("Background inventory refresh failed:", error);
    } finally {
      if (!background) setLoading(false);
      else setRefreshing(false);
    }
  }, [branchFilter, page, searchQuery]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSearchQuery(search.trim());
      setPage(0);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [search]);
  const searching = useSearchPending(search, searchQuery, items);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Realtime: refresh when inventory changes
  useRealtime(
    [
      "inventory_items",
      "inventory_usage_log",
      "inventory_restocks",
      "service_inventory_requirements",
      "order_items",
    ],
    () => loadData(true),
  );

  // ===== STOCK PREDICTION =====
  function predictDaysLeft(item) {
    return predictInventoryDaysLeft(item, usageLogs, serviceRecipes, serviceOrderItems);
  }

  function openNew() {
    setEditing(null);
    setStockReason("");
    setInitialCost("");
    setForm({
      name: "",
      branch: role === "staff" ? branch : (branchNames[0] || ""),
      unit: "pcs",
      current_stock: "",
      minimum_stock: "",
      cost_per_unit: "",
    });
    setShowModal(true);
  }

  function openEdit(item) {
    const values = {
      name: item.name,
      branch: item.branch || branchNames[0] || "",
      unit: item.unit,
      current_stock: item.current_stock,
      minimum_stock: item.minimum_stock,
      cost_per_unit: item.cost_per_unit,
    };
    setEditing(item);
    setStockReason("");
    setEditBaseline(values);
    setInitialCost("");
    setForm(values);
    setShowModal(true);
  }

  async function handleSubmit(e) {
    e.preventDefault();
    if (savingItem) return;
    const unitProblem = wholeNumberProblem(form.unit, form.current_stock, "Current stock")
      || wholeNumberProblem(form.unit, form.minimum_stock, "Minimum stock level");
    if (unitProblem) return toast.error(unitProblem);
    if (stockChanged && !stockReason.trim()) return toast.error("Enter the reason for the stock change.");
    setSavingItem(true);
    let error = null;
    try {
      if (editing) {
        const payload = {
          name: form.name.trim(),
          minimum_stock: parseFloat(form.minimum_stock) || 0,
          cost_per_unit: parseFloat(form.cost_per_unit) || 0,
        };
        // Administrators may also correct branch, unit, and stock. Send only
        // the fields they changed: re-sending the stock shown when the form
        // opened would undo any order deduction made in the meantime.
        if (branchChanged) payload.branch = form.branch;
        if (unitChanged) payload.unit = form.unit;
        ({ error } = await supabase
          .from("inventory_items")
          .update(payload)
          .eq("id", editing.id));
        // The stock goes through the stock correction, which requires a
        // reason and records the stock before and after.
        if (!error && stockChanged) await correctInventoryStock(editing.id, editedStock, stockReason.trim());
      } else {
        await createBranchInventoryItem({
          name: form.name.trim(),
          branch: form.branch,
          unit: form.unit,
          quantity: parseFloat(form.current_stock) || 0,
          minimumStock: parseFloat(form.minimum_stock) || 0,
          costTotal: parseFloat(initialCost) || 0,
        });
      }
    } catch (createError) {
      setSavingItem(false);
      return toast.error(createError.message || "Unable to save inventory item.");
    }
    if (error) {
      setSavingItem(false);
      return toast.error(error.message);
    }
    toast.success(branchChanged
      ? `Item moved to ${form.branch}. Link it again on the Services page.`
      : editing ? "Item updated!" : "Item added!");
    setShowModal(false);
    await loadData(true);
    setSavingItem(false);
  }

  async function handleRestock(e) {
    e.preventDefault();
    if (restocking) return;
    const qty = parseFloat(restockQty);
    if (!qty || qty <= 0) return toast.error("Enter a valid quantity");
    const unitProblem = wholeNumberProblem(showRestock.unit, restockQty, "Quantity to add");
    if (unitProblem) return toast.error(unitProblem);

    setRestocking(true);
    try {
      await restockBranchInventory({
        itemId: showRestock.id,
        quantity: qty,
        costTotal: parseFloat(restockCost) || null,
      });
    } catch (error) {
      toast.error(error.message);
      setRestocking(false);
      return;
    }

    toast.success("Stock restocked!");
    setShowRestock(null);
    setRestockQty("");
    setRestockCost("");
    await loadData(true);
    setRestocking(false);
  }

  async function deleteItem() {
    if (!itemToDelete || deleting) return;
    setDeleting(true);
    try {
      const { error } = await supabase
        .from("inventory_items")
        .delete()
        .eq("id", itemToDelete.id);
      if (error) throw error;
      toast.success("Item archived");
      setItemToDelete(null);
      loadData(true);
    } catch (error) {
      toast.error(error.message);
    } finally {
      setDeleting(false);
    }
  }

  function requestArchive(item) {
    const activeRecipes = serviceRecipes.filter(row => row.inventory_item_id === item.id && row.is_active !== false).length;
    const activeAddons = serviceAddonConfigs.filter(row => row.inventory_item_id === item.id && row.is_active !== false).length;
    setItemToDelete({ ...item, activeRecipes, activeAddons });
  }

  const filtered = items;
  const { sortedRows, sort, requestSort } = useSortableRows(filtered, "item", {
    item: (item) => item.name,
    branch: (item) => item.branch,
    stock: (item) => Number(item.current_stock),
    minimum: (item) => Number(item.minimum_stock),
    status: (item) => Number(item.current_stock) <= Number(item.minimum_stock) ? 0 : 1,
    forecast: (item) => predictDaysLeft(item) ?? Number.POSITIVE_INFINITY,
  });
  const changedRows = useChangedRows(filtered);

  useEscapeToClose(showModal, () => setShowModal(false));
  useEscapeToClose(Boolean(showRestock), () => setShowRestock(null));
  if (showPageLoader) return <PageLoader label="Loading inventory…" />;
  if (loadError) return <PageError message={loadError} onRetry={loadData} />;

  return (
    <>
      <TableToolbar actions={<button className="btn btn-primary" onClick={openNew}><Plus size={18} /> Add Item</button>}>
        <div
          style={{
            display: "flex",
            gap: 12,
            alignItems: "center",
            flexWrap: "wrap",
          }}
        >
          {/* SEARCH */}
          <div className="search-box">
            <SearchStatusIcon searching={searching} />

            <input aria-label="Search items" autoComplete="off"
              placeholder="Search items…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          {/* ADMIN ONLY BRANCH FILTER */}
          {role === "admin" && (
            <select aria-label="Filter by branch"
              className="form-control"
              value={branchFilter}
              onChange={(e) => { setBranchFilter(e.target.value); setPage(0); }}
              style={{
                width: 240,
              }}
            >
              <option value="all">All Branches</option>

              {branchNames.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
          )}
        </div>

      </TableToolbar>

      <p className="analytics-card-note page-intro-note">
        Stock on hand per branch. <strong>Days left</strong> is how long the stock lasts at the average daily use of the last 30 days: red is 3 days or less, orange is 7 days or less.
      </p>
      {refreshing && <div className="section-fetch-state"><InlineSkeleton label="Refreshing inventory…" /></div>}

      <DataTable ariaLabel="Inventory items" busy={refreshing || searching}>
            <thead>
              <tr>
                <SortableHeader label="Item" column="item" sort={sort} onSort={requestSort} />
                {role === "admin" && <SortableHeader label="Branch" column="branch" sort={sort} onSort={requestSort} />}
                <SortableHeader label="Stock" column="stock" sort={sort} onSort={requestSort} />
                <SortableHeader label="Minimum" column="minimum" sort={sort} onSort={requestSort} />
                <SortableHeader label="Status" column="status" sort={sort} onSort={requestSort} />
                <SortableHeader label="Days left (est.)" column="forecast" sort={sort} onSort={requestSort} />
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {sortedRows.length === 0 ? (
                <EmptyState colSpan={role === "admin" ? 7 : 6} message="No items found" />
              ) : (
                sortedRows.map((item) => {
                  const isLow =
                    Number(item.current_stock) <= Number(item.minimum_stock);
                  const pct =
                    Number(item.minimum_stock) > 0
                      ? Math.min(
                          (Number(item.current_stock) /
                            (Number(item.minimum_stock) * 3)) *
                            100,
                          100,
                        )
                      : 100;
                  const daysLeft = predictDaysLeft(item);
                  let forecastColor = "var(--success)";
                  if (daysLeft !== null) {
                    if (daysLeft <= 3) forecastColor = "var(--danger)";
                    else if (daysLeft <= 7) forecastColor = "var(--warning)";
                  }
                  return (
                    <tr key={item.id} className={changedRows.has(item.id) ? "row-updated" : undefined}>
                      <td data-card-primary data-label="Item"
                        style={{
                          fontWeight: 600,
                          color: "var(--text-primary)",
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                          }}
                        >
                          <Package
                            size={16}
                            style={{ color: "var(--text-muted)" }}
                          />
                          {item.name}
                        </div>
                      </td>
                      {role === "admin" && (
                      <td data-label="Branch">
                        <span className="badge badge-ok">
                          {item.branch || "—"}
                        </span>
                      </td>
                      )}

                      <td data-label="Stock">
                        <div>
                          <span
                            style={{
                              fontWeight: 600,
                              color: "var(--text-primary)",
                            }}
                          >
                            {item.current_stock}
                          </span>
                          <span style={{ color: "var(--text-muted)" }}>
                            {" "}
                            {item.unit}
                          </span>
                        </div>
                        <div
                          className="progress-bar-container"
                          style={{ marginTop: 4, width: 80 }}
                        >
                          <div
                            className="progress-bar-fill"
                            style={{
                              width: `${pct}%`,
                              background: isLow
                                ? "var(--danger)"
                                : pct < 40
                                  ? "var(--warning)"
                                  : "var(--success)",
                            }}
                          />
                        </div>
                      </td>
                      <td data-label="Minimum level">
                        {item.minimum_stock} {item.unit}
                      </td>
                      <td data-label="Status">
                        {isLow ? (
                          <span className="badge badge-low">
                            <AlertTriangle
                              size={12}
                              style={{ marginRight: 4 }}
                            />{" "}
                            Low
                          </span>
                        ) : (
                          <span className="badge badge-ok">OK</span>
                        )}
                      </td>
                      <td data-label="Forecast">
                        {daysLeft !== null ? (
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 6,
                            }}
                          >
                            <TrendingDown
                              size={14}
                              style={{ color: forecastColor }}
                            />
                            <span
                              style={{
                                fontWeight: 600,
                                color: forecastColor,
                                fontSize: 13,
                              }}
                            >
                              {daysLeft}d
                            </span>
                            <span
                              style={{
                                color: "var(--text-muted)",
                                fontSize: 12,
                              }}
                            >
                              left
                            </span>
                          </div>
                        ) : (
                          <span
                            style={{ color: "var(--text-muted)", fontSize: 12 }}
                          >
                            Not enough use yet
                          </span>
                        )}
                      </td>
                      <td data-card-actions data-label="Actions">
                        <div className="row-actions">
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            aria-label={`Restock ${item.name}`}
                            onClick={() => {
                              setShowRestock(item);
                              setRestockQty("");
                              setRestockCost("");
                            }}
                          >
                            <RefreshCw size={14} aria-hidden="true" /> Restock
                          </button>
                          <RowActionsMenu
                            label={`More actions for ${item.name}`}
                            items={[
                              { key: "edit", label: "Edit item", icon: Edit2, onSelect: () => openEdit(item) },
                              { key: "archive", label: "Archive item", icon: Trash2, tone: "danger", onSelect: () => requestArchive(item) },
                            ]}
                          />
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
      </DataTable>

      <Pagination
        page={page}
        totalPages={totalPages}
        totalCount={totalCount}
        pageSize={PAGE_SIZE}
        onPageChange={setPage}
        label="Inventory pages"
        itemLabel="inventory items"
      />

      {/* Add/Edit Item Modal */}
      {showModal && (
        <div className="modal-overlay" onClick={() => setShowModal(false)}>
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="inventory-modal-title" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div>
                <h3 id="inventory-modal-title">{editing ? "Edit Item" : "Add Item"}</h3>
                <p>Set the item’s branch, measuring unit, and stock threshold.</p>
              </div>
              <button className="btn-icon" type="button" aria-label="Close inventory item form" onClick={() => setShowModal(false)}>
                <X size={20} />
              </button>
            </div>
            <form onSubmit={handleSubmit}>
              <div className="modal-body">
                <div className="form-row">
                  <div className="form-group">
                    <label htmlFor="inventory-item-name">Item Name *</label>
                    <input id="inventory-item-name" autoComplete="off"
                      className="form-control"
                      placeholder="e.g. Ariel Powder"
                      value={form.name}
                      onChange={(e) =>
                        setForm((f) => ({ ...f, name: e.target.value }))
                      }
                      required
                    />
                  </div>
                </div>
                <div className="form-row">
                  {/* BRANCH */}
                  {/* ADMIN ONLY BRANCH ASSIGNMENT */}
                  {role === "admin" && (
                    <div className="form-group">
                      <label htmlFor="inventory-item-branch">Assigned Branch *</label>

                      <select id="inventory-item-branch"
                        className="form-control"
                        value={form.branch}
                        onChange={(e) =>
                          setForm((f) => ({
                            ...f,
                            branch: e.target.value,
                          }))
                        }
                      >
                        {branchNames.map((b) => (
                          <option key={b} value={b}>
                            {b}
                          </option>
                        ))}
                      </select>
                      {branchChanged ? (
                        <InfoNote compact tone="warning" title="Service links will be turned off">
                          Moving {form.name.trim() || "this item"} from {editBaseline.branch} to {form.branch} turns off its service links. Link it again on the Services page for {form.branch}.
                        </InfoNote>
                      ) : editing && <span className="form-hint inventory-edit-hint">Moving an item to another branch turns off its service links.</span>}
                    </div>
                  )}

                  {/* UNIT */}
                  <div className="form-group">
                    <label htmlFor="inventory-item-unit">Unit</label>

                    <select id="inventory-item-unit"
                      className={`form-control ${editing && !isAdmin ? "is-readonly" : ""}`}
                      value={form.unit}
                      disabled={Boolean(editing) && !isAdmin}
                      onChange={(e) =>
                        setForm((f) => ({
                          ...f,
                          unit: e.target.value,
                        }))
                      }
                    >
                      {UNIT_OPTIONS.map(([value, label]) => (
                        <option key={value} value={value}>{label}</option>
                      ))}
                    </select>
                    {editing && !isAdmin && <span className="form-hint is-readonly-hint">Read-only · The measuring unit is locked to preserve inventory history.</span>}
                    {unitChanged ? (
                      <InfoNote compact tone="warning" title="Past records keep the old unit">
                        Usage and restock records already saved stay in {unitLabel(editBaseline.unit).toLowerCase()}. Make sure the current stock and minimum level are in {unitLabel(form.unit).toLowerCase()}.
                      </InfoNote>
                    ) : editing && isAdmin && <span className="form-hint inventory-edit-hint">Past usage and restock records keep their original unit.</span>}
                  </div>
                </div>
                <div className="form-row">
                  <div className="form-group">
                    <label htmlFor="inventory-current-stock">Current Stock *</label>
                    <input id="inventory-current-stock" autoComplete="off"
                      className={`form-control ${editing && !isAdmin ? "is-readonly" : ""}`}
                      type="number"
                      min="0"
                      step={stockStep(form.unit)}
                      placeholder="0"
                      value={form.current_stock}
                      disabled={Boolean(editing) && !isAdmin}
                      onChange={(e) =>
                        setForm((f) => ({
                          ...f,
                          current_stock: e.target.value,
                        }))
                      }
                      required
                    />
                    {editing && !isAdmin && <span className="form-hint is-readonly-hint">Read-only · Use Restock to increase stock. Order usage and cancellations update it automatically.</span>}
                    {stockChanged ? (
                      <InfoNote compact tone="warning" title="Stock correction">
                        Stock changes from {editBaseline.current_stock} to {editedStock} {form.unit}. The stock before and after and your reason are recorded in the Audit Log. For deliveries, use Restock so the cost is recorded.
                      </InfoNote>
                    ) : null}
                    {stockChanged ? (
                      <div className="form-group" style={{ marginTop: 8 }}>
                        <label htmlFor="inventory-stock-reason">Reason for the stock change *</label>
                        <textarea id="inventory-stock-reason" className="form-control" rows={2} maxLength={500} required
                          value={stockReason} placeholder="For example: recount on Dec 10 found 2 fewer sachets"
                          onChange={(e) => setStockReason(e.target.value)} />
                      </div>
                    ) : editing && isAdmin && <span className="form-hint inventory-edit-hint">For corrections such as a recount. Use Restock for deliveries.</span>}
                  </div>
                  <div className="form-group">
                    <label htmlFor="inventory-minimum-stock">Minimum Stock Level</label>
                    <input id="inventory-minimum-stock" autoComplete="off"
                      className="form-control"
                      type="number"
                      min="0"
                      step={stockStep(form.unit)}
                      placeholder="0"
                      value={form.minimum_stock}
                      onChange={(e) =>
                        setForm((f) => ({
                          ...f,
                          minimum_stock: e.target.value,
                        }))
                      }
                    />
                  </div>
                </div>
                {!editing && <div className="form-row">
                  <div className="form-group">
                    <label htmlFor="inventory-initial-cost">Total Initial Stock Cost (₱)</label>
                    <input id="inventory-initial-cost" autoComplete="off"
                      className="form-control"
                      type="number"
                      min="0"
                      step="0.01"
                      placeholder="0.00"
                      value={initialCost}
                      onChange={(e) => setInitialCost(e.target.value)}
                    />
                    <InfoNote compact title="Initial stock cost">
                      Enter the total amount paid for the starting quantity. Leave blank if there was no purchase cost.
                    </InfoNote>
                  </div>
                </div>}
                <InfoNote title="Automatic deductions and forecasts">
                  Automatic deductions are configured per service and branch from the Services page. Inventory forecasts use those configured items together with recorded usage.
                </InfoNote>
              </div>
              <div className="modal-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={savingItem}
                  onClick={() => setShowModal(false)}
                >
                  Cancel
                </button>
                <LoadingButton type="submit" className="btn btn-primary" loading={savingItem} loadingLabel={editing ? "Updating…" : "Adding…"}>
                  {editing ? "Update" : "Add Item"}
                </LoadingButton>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Restock Modal */}
      {showRestock && (
        <div className="modal-overlay" onClick={() => setShowRestock(null)}>
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="restock-modal-title"
            style={{ maxWidth: 400 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div>
                <h3 id="restock-modal-title">Restock {showRestock.name}</h3>
                <p>Record the quantity received and optional purchase details.</p>
              </div>
              <button className="btn-icon" type="button" aria-label="Close restock form" disabled={restocking} onClick={() => setShowRestock(null)}>
                <X size={20} />
              </button>
            </div>
            <form onSubmit={handleRestock}>
              <div className="modal-body">
                <p
                  style={{
                    fontSize: 13,
                    color: "var(--text-muted)",
                    marginBottom: 16,
                  }}
                >
                  Current stock:{" "}
                  <strong style={{ color: "var(--text-primary)" }}>
                    {showRestock.current_stock} {showRestock.unit}
                  </strong>
                </p>
                <div className="form-group">
                  <label htmlFor="restock-quantity">Quantity to Add *</label>
                  <input id="restock-quantity" autoComplete="off"
                    className="form-control"
                    type="number"
                    step={stockStep(showRestock.unit)}
                    min={isCountableUnit(showRestock.unit) ? "1" : "0.01"}
                    placeholder="0"
                    value={restockQty}
                    onChange={(e) => setRestockQty(e.target.value)}
                    required
                  />
                </div>
                <div className="form-group">
                  <label htmlFor="restock-cost">Total Cost (₱)</label>
                  <input id="restock-cost" autoComplete="off"
                    className="form-control"
                    type="number"
                    step="0.01"
                    placeholder="0.00"
                    value={restockCost}
                    onChange={(e) => setRestockCost(e.target.value)}
                  />
                </div>
              </div>
              <div className="modal-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={restocking}
                  onClick={() => setShowRestock(null)}
                >
                  Cancel
                </button>
                <LoadingButton type="submit" className="btn btn-success" loading={restocking} loadingLabel="Restocking…">
                  <RefreshCw size={16} /> Restock
                </LoadingButton>
              </div>
            </form>
          </div>
        </div>
      )}
      <ConfirmDialog
        open={Boolean(itemToDelete)}
        title="Archive inventory item?"
        message={itemToDelete ? <>
          <strong>{itemToDelete.name}</strong> will no longer be available for branch stock checks or new orders.{" "}
          {(itemToDelete.activeRecipes > 0 || itemToDelete.activeAddons > 0) && <> Archiving will automatically disable {itemToDelete.activeRecipes + itemToDelete.activeAddons} active service link{itemToDelete.activeRecipes + itemToDelete.activeAddons === 1 ? "" : "s"} ({itemToDelete.activeRecipes} automatic deduction and {itemToDelete.activeAddons} optional add-on). Those services will stop consuming or offering this item. </>}
          An administrator can restore the item later, but its service links must be re-enabled in Service Configuration.
        </> : ""}
        confirmLabel="Archive Item"
        cancelLabel="Keep Item"
        loading={deleting}
        onConfirm={deleteItem}
        onClose={() => setItemToDelete(null)}
      />
    </>
  );
}
