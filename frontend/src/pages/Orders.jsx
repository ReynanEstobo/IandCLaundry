import { format } from "date-fns";
import {
  ArrowRight,
  Banknote,
  CheckCircle2,
  ChevronDown,
  CircleCheckBig,
  CircleX,
  Clock,
  Inbox,
  LayoutGrid,
  List,
  Loader2,
  LoaderCircle,
  Mail,
  PenLine,
  Minus,
  PackageCheck,
  Plus,
  RotateCcw,
  Search,
  TriangleAlert,
  User,
  X,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import useEscapeToClose from "../components/useEscapeToClose";
import toast from "react-hot-toast";
import { supabase } from "../lib/supabase";
import { useRealtime } from "../lib/useRealtime";
import { sendEmail } from "../services/api/notificationApi";
import { cancelBranchOrder, collectBranchOrderPayment, correctOrderPayment, createBranchOrder, getOrdersPage, lookupCustomerByPhone, settleAndReleaseBranchOrder, transitionAllOrderServiceItems, transitionBranchOrder, updateOrderItemSupplies } from "../services/api/operationsApi";
import { useAuth } from "../context/AuthContext";
import { useShowPageLoader, InlineSkeleton, PageError, PageLoader, TableSkeleton } from "../components/AsyncState";
import LoadingButton from "../components/LoadingButton";
import InfoNote from "../components/InfoNote";
import { InfoToggle, StepHint } from "../components/StepHint";
import ConfirmDialog from "../components/ConfirmDialog";
import Pagination from "../components/Pagination";
import RowActionsMenu from "../components/RowActionsMenu";
import { useSearchPending, SearchStatusIcon, useChangedRows } from "../components/DataView";
import { isValidPhilippineMobile } from "../utils/validation";
import { orderItemsTotal, pricingInputLabel, serviceItemSubtotal, validServiceItem } from "../utils/orderPricing";
import { getAvailableOrderAddons, groupOrderAddonsByService, resolveBranchId, retainAvailableOrderAddons } from "../utils/orderAddons";
import { choicesFromRecorded, describeSupplyChange, peso, serviceLoads, serviceRecipe, supplyCharge, supplyChoiceProblem, supplyChoicesPayload } from "../utils/orderSupplies";
import OrderSupplyChoices from "../components/OrderSupplyChoices";
import useActiveBranches from "../hooks/useActiveBranches";
import { quantity, unitName } from "../utils/alertText";
import { canStaffUndoStage, moveBackStatus, undoSecondsLeft, withUndoDeadline } from "../utils/orderStageRules";

const PROCESS_FLOW = [
  "received",
  "on_process",
  "ready",
];
const STATUS_FILTERS = ["all", ...PROCESS_FLOW, "released", "cancelled"];
const STATUS_LABELS = {
  received: "Received",
  on_process: "On Process",
  completed: "Completed",
  ready: "Ready for pick-up",
  released: "Released",
  cancelled: "Cancelled",
};
const STATUS_ICONS = {
  received: <Inbox size={15} />,
  on_process: <LoaderCircle size={15} />,
  ready: <PackageCheck size={15} />,
  released: <CircleCheckBig size={15} />,
  cancelled: <CircleX size={15} />,
};

// Cancelling returns supplies only for services that have not started yet;
// supplies already used for washing stay deducted.
function cancelStockReturn(order) {
  const items = serviceItemsForDisplay(order);
  const notStarted = items.filter((item) => (item.status || order.status) === "received");
  if (order.status === "received" && notStarted.length === items.length) return "all";
  return notStarted.length ? "some" : "none";
}

function cancelStockText(order) {
  const branch = order.branch || "this branch";
  const items = serviceItemsForDisplay(order);
  const which = cancelStockReturn(order);
  if (which === "all") return <>The supplies taken for this order are returned to the stock of <b>{branch}</b>.</>;
  if (which === "none") return "Work on this order has already started, so the supplies already used stay deducted from stock.";
  const names = items.filter((item) => (item.status || order.status) === "received").map((item) => item.service_name_snapshot || "Laundry service");
  return <>Supplies for services not started yet ({names.join(", ")}) are returned to the stock of <b>{branch}</b>. Supplies already used for started services stay deducted.</>;
}

function serviceItemsForDisplay(order) {
  if (order?.order_items?.length) return order.order_items;
  return [{
    id: `legacy-${order?.id}`,
    service_name_snapshot: order?.service_types?.name || "Laundry service",
    weight_kg: order?.weight_kg,
    loads: 1,
    subtotal: order?.total_price,
    status: order?.status,
    pricing_type_snapshot: "legacy",
  }];
}

// The services of one order as a compact sub-table: one row per service with
// its add-ons beneath it. The order number is on the row/card it opens from.
function OrderServicesDetail({ order, id, onChangeSupplies }) {
  const items = serviceItemsForDisplay(order);
  return (
    <section id={id} className="order-services-detail" aria-label={`Services in order ${order.order_number}`}>
      <div className="order-services-table" role="table" aria-label={`Services in order ${order.order_number}`}>
        <div className="order-services-row order-services-head" role="row">
          <span role="columnheader">Service</span>
          <span role="columnheader">Weight</span>
          <span role="columnheader">Loads</span>
          <span role="columnheader">Subtotal</span>
        </div>
        {items.map((item, index) => (
          <div className="order-services-row" role="row" key={item.id || `${order.id}-${index}`}>
            <span className="order-services-name" role="cell">
              <span className="order-service-number" aria-hidden="true">{index + 1}</span>
              <span>
                <strong>{item.service_name_snapshot || "Laundry service"}</strong>
                {item.order_item_addons?.length > 0 && (
                  <span className="order-service-addons">
                    <span className="order-service-addons-title">Add-ons</span>
                    <ul aria-label={`Add-ons for ${item.service_name_snapshot || "service"}`}>
                      {item.order_item_addons.map((addon) => (
                        <li key={addon.id}>
                          <span>{addon.item_name_snapshot} {"×"} {Number(addon.quantity).toLocaleString()}</span>
                          <span>{"₱"}{Number(addon.subtotal).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                        </li>
                      ))}
                    </ul>
                  </span>
                )}
                {item.order_item_supplies?.length > 0 && (
                  <span className="order-service-addons">
                    <span className="order-service-addons-title">Supplies changed for this customer</span>
                    <ul aria-label={`Supplies changed for ${item.service_name_snapshot || "service"}`}>
                      {item.order_item_supplies.map((change) => (
                        <li key={change.id}>
                          <span>{describeSupplyChange(change)}</span>
                          <span>
                            {quantity(change.quantity, change.unit_snapshot)}
                            {Number(change.extra_charge) > 0 ? ` · +${peso(change.extra_charge)}` : ""}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </span>
                )}
                {onChangeSupplies && order.status === "received" && item.status === "received" && !String(item.id).startsWith("legacy-") && (
                  <button type="button" className="btn btn-sm btn-secondary order-supply-change-btn" onClick={() => onChangeSupplies(order, item)}>
                    Change supplies
                  </button>
                )}
              </span>
            </span>
            <span role="cell" data-label="Weight">{Number(item.weight_kg || 0).toLocaleString()} kg</span>
            <span role="cell" data-label="Loads">{Number(item.loads || 1).toLocaleString()}</span>
            <span role="cell" data-label="Subtotal">₱{Number(item.subtotal || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function formatOrderEta(order) {
  if (!order?.estimated_ready_at) return "ETA unavailable";
  return new Date(order.estimated_ready_at).toLocaleString("en-PH", {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
}

function isOrderOverdue(order) {
  return ["received", "on_process"].includes(order?.status)
    && Boolean(order?.estimated_ready_at)
    && new Date(order.estimated_ready_at).getTime() < Date.now();
}

// Only administrators can open Notifications → Delivery Audit.
function retryNote(isAdmin) {
  return isAdmin
    ? "You can retry it from Notifications → Delivery Audit."
    : "An administrator can retry it from Notifications → Delivery Audit.";
}

async function sendReadyEmail(order, customerName, customerEmail, isAdmin = false) {
  if (!customerEmail) return;
  try {
    const res = await sendEmail({
        to: customerEmail,
        orderId: order.id,
        notificationType: "ready_for_pickup",
        subject: `Your I&C Laundry order is ready - ${order.order_number}`,
        body: `Hello ${customerName || "Customer"},\n\nYour laundry is ready for pickup at I&C Laundry.\n\nTracking number: ${order.order_number}\n\nYou may collect it during our regular business hours. Please bring your tracking number so our staff can locate your order.\n\nThank you,\nI&C Laundry`,
    });
    if (res.duplicate) {
      toast(res.message);
      return true;
    }
    if (res.success) {
      toast.success(`Email notification sent to ${customerEmail}`);
      if (res.auditRecorded === false) toast.error("Email was sent, but its audit record could not be saved.");
      return true;
    }
  } catch {
    // Reported below: staff must know the customer was not told.
  }
  toast.error(`The ready-for-pickup email to ${customerEmail} could not be sent. Contact the customer. ${retryNote(isAdmin)}`, { duration: 8000 });
  return false;
}

async function sendOrderReceivedEmail(
  orderId,
  orderNumber,
  customerName,
  customerEmail,
  serviceName,
  weightKg,
  totalPrice,
  estimatedReadyAt,
  isAdmin = false,
  supplyChanges = [],
) {
  if (!String(customerEmail || "").trim()) return;
  try {
    const completionText = estimatedReadyAt
      ? new Date(estimatedReadyAt).toLocaleString("en-PH", { month: "long", day: "numeric", hour: "numeric", minute: "2-digit" })
      : "to be confirmed";

    const res = await sendEmail({
        to: customerEmail,
        orderId,
        notificationType: "order_received",
        subject: `We received your I&C Laundry order - ${orderNumber}`,
        body: `Hello ${customerName || "Customer"},\n\nWe have received your laundry order. Here is a copy of the information recorded by our staff.\n\nOrder summary:\n- Tracking number: ${orderNumber}\n- Service: ${serviceName}\n- Weight: ${weightKg} kg\n- Total: ₱${totalPrice.toLocaleString()}\n${supplyChanges.length ? `\nSupplies you asked for:\n${supplyChanges.map((change) => `- ${change}`).join("\n")}\n` : ""}\nEstimated pickup time: ${completionText}\n\nYou can check the order status on our website using the tracking number above. We will send another message when the order is ready.\n\nThank you,\nI&C Laundry`,
    });
    if (res.duplicate) {
      toast(res.message);
      return;
    }
    if (res.success) {
      toast.success(`Order confirmation email sent to ${customerEmail}`);
      if (res.auditRecorded === false) toast.error("Email was sent, but its audit record could not be saved.");
      return;
    }
  } catch {
    // Reported below; the order itself was saved.
  }
  toast.error(`The order was saved, but the confirmation email to ${customerEmail} could not be sent. ${retryNote(isAdmin)}`, { duration: 8000 });
}

export default function Orders() {
  const branchNames = useActiveBranches();
  const { role, branch, staffId } = useAuth();
  const isAdmin = role === "admin";
  const [showPaymentModal, setShowPaymentModal] = useState(false);
  const [releaseConfirmationOrder, setReleaseConfirmationOrder] = useState(null);
  const [manualPickupReminder, setManualPickupReminder] = useState(null);
  const [showAdditionalPaymentModal, setShowAdditionalPaymentModal] = useState(false);
  const [additionalPayment, setAdditionalPayment] = useState({ amount: "", paymentMethod: "cash" });
  const [recordingPayment, setRecordingPayment] = useState(false);
  // Administrator payment correction: the order, its payment entries, and the form.
  const [paymentCorrection, setPaymentCorrection] = useState(null);
  const [savingCorrection, setSavingCorrection] = useState(false);
  const [cancellingOrder, setCancellingOrder] = useState(null);
  const [cancellationReason, setCancellationReason] = useState("");
  const [isCancelling, setIsCancelling] = useState(false);
  const [selectedOrder, setSelectedOrder] = useState(null);
  const [orders, setOrders] = useState([]);
  // The board loads each active stage on its own (up to BOARD_STAGE_LIMIT
  // orders per column) with its real total, instead of grouping the 10 orders
  // on the current table page.
  const [boardColumns, setBoardColumns] = useState({});
  // The end of this person's own undo time per order, as last seen. It tells
  // "your time ran out" apart from "someone else changed the order since".
  const undoMemory = useRef(new Map());
  const lastStageError = useRef("");
  function rememberUndo(order) {
    if (order?.undo_until && order.undo_staff_id === staffId) undoMemory.current.set(order.id, order.undo_until);
  }
  useEffect(() => {
    [...orders, ...Object.values(boardColumns).flatMap((column) => column.orders || [])].forEach(rememberUndo);
  }); // after every render: cheap, and always uses the current staff id
  // Re-render when the next staff undo window ends, so "Move back" disappears
  // exactly then.
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    if (role === "admin") return undefined;
    const now = Date.now();
    const deadlines = [...orders, ...Object.values(boardColumns).flatMap((column) => column.orders || [])]
      .map((order) => order.undo_until)
      .filter((deadline) => deadline && deadline > now);
    if (!deadlines.length) return undefined;
    const timer = window.setTimeout(() => setClock(Date.now()), Math.min(...deadlines) - now + 50);
    return () => window.clearTimeout(timer);
  }, [role, orders, boardColumns, clock]);
  const [page, setPage] = useState(0);
  const PAGE_SIZE = 10;
  const BOARD_STAGE_LIMIT = 50;
  const [totalCount, setTotalCount] = useState(0);

  const totalPages = Math.ceil(totalCount / PAGE_SIZE);
  const [serviceTypes, setServiceTypes] = useState([]);
  const [branchRecords, setBranchRecords] = useState([]);
  const [soapItems, setSoapItems] = useState([]);
  // Each service's usual supplies, and the stock that can replace them when a
  // customer asks. If these cannot load, orders simply use the usual supplies.
  const [supplyRecipes, setSupplyRecipes] = useState([]);
  const [supplyStock, setSupplyStock] = useState([]);
  const [supplyReplacements, setSupplyReplacements] = useState([]);
  // Changing the supplies of a service whose order is still "Received".
  const [supplyEdit, setSupplyEdit] = useState(null);
  const [savingSupplyEdit, setSavingSupplyEdit] = useState(false);
  const [loading, setLoading] = useState(true);
  const showPageLoader = useShowPageLoader(loading);
  const [loadError, setLoadError] = useState("");
  const [showModal, setShowModal] = useState(false);
  const [editing, setEditing] = useState(null);
  const [filter, setFilter] = useState("all");

  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [settings, setSettings] = useState({});
  const [viewMode, setViewMode] = useState("table");
  const [expandedServicesOrderId, setExpandedServicesOrderId] = useState(null);
  const [dragOrder, setDragOrder] = useState(null);
  const [updatingOrderId, setUpdatingOrderId] = useState(null);
  const [correctionOrder, setCorrectionOrder] = useState(null);
  const [correctionTarget, setCorrectionTarget] = useState("");
  const [correctionReason, setCorrectionReason] = useState("");
  const [tableLoading, setTableLoading] = useState(false);
  const [savingOrder, setSavingOrder] = useState(false);
  const orderRequestId = useRef(globalThis.crypto.randomUUID());
  const hasLoadedOrders = useRef(false);
  const paginationRefresh = useRef(false);
  const filterRefresh = useRef(false);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSearchQuery(searchInput.trim());
      setPage(0);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [searchInput]);
  const searching = useSearchPending(searchInput, searchQuery, orders);

  useEffect(() => {
    if (settings?.defaultview) {
      setViewMode(settings.defaultview);
    }
  }, [settings]);

  const mappedSettings = {
    bundleKg: settings.bundlekg,
    bundlePrice: settings.bundleprice,
    addonPrice: settings.addonprice,
  };
  const BUNDLE_KG = Number(mappedSettings.bundleKg) || 8;
  const BUNDLE_PRICE = Number(mappedSettings.bundlePrice) || 200;
  const EXCESS_KG_PRICE = Number(settings.excesskgprice) || 30;

  const [form, setForm] = useState({
    customer_id: "",
    customer_phone: "",
    customer_name: "",
    customer_email: "",
    items: [{ service_type_id: "", weight_kg: "", quantity: "1" }],
    payment_method: "cash",
    payment_status: "unpaid",
    amount_paid: "",
    branch: branchNames[0] || "",
    addons: {},
  });
  // Match the same branch UUID and service association that the database
  // validates. Inventory-item branch labels are display data, not authority.
  const selectedAddOnBranch = isAdmin ? form.branch : branch;
  const selectedAddOnBranchId = resolveBranchId(branchRecords, selectedAddOnBranch);
  const selectedServiceIds = new Set(form.items.map(item => String(item.service_type_id)).filter(Boolean));
  const branchInventoryItems = getAvailableOrderAddons(
    soapItems,
    selectedAddOnBranchId,
    selectedServiceIds,
  );
  const addonGroups = groupOrderAddonsByService(
    branchInventoryItems,
    serviceTypes,
    form.items.map(item => item.service_type_id),
  );
  // Step 3 (new orders only): each selected service with its usual supplies.
  const supplyStepOffset = editing ? 0 : 1;
  const supplyServices = form.items.map((item, index) => {
    const service = serviceTypes.find((candidate) => String(candidate.id) === String(item.service_type_id));
    if (!service) return null;
    return {
      index,
      label: form.items.length > 1 ? `Service ${index + 1} · ${service.name}` : service.name,
      recipe: serviceRecipe(supplyRecipes, supplyStock, selectedAddOnBranchId, item.service_type_id, supplyReplacements),
      loads: serviceLoads(item.weight_kg, service),
      weightEntered: Number(item.weight_kg) > 0,
      choices: item.supplies,
    };
  }).filter(Boolean);
  const availableAddonKey = branchInventoryItems.map(item => String(item.id)).sort().join("\n");
  const selectedAddonKey = Object.entries(form.addons || {}).filter(([, quantity]) => Number(quantity) > 0)
    .map(([id]) => String(id)).sort().join("\n");
  const unavailableAddonNotice = useRef("");

  useEffect(() => {
    // If inventory is archived or a service/branch changes while the create
    // dialog is open, remove stale selections before recalculating price or
    // submitting. Editing an existing order keeps its historical add-on data.
    if (!showModal || editing || !selectedAddonKey) return;
    const availableIds = availableAddonKey ? availableAddonKey.split("\n") : [];
    const available = new Set(availableIds);
    const staleIds = selectedAddonKey.split("\n").filter(id => !available.has(id));
    if (!staleIds.length) return;

    setForm(current => ({
      ...current,
      addons: retainAvailableOrderAddons(current.addons, availableIds),
    }));
    const noticeKey = `${selectedAddonKey}=>${availableAddonKey}`;
    if (unavailableAddonNotice.current !== noticeKey) {
      unavailableAddonNotice.current = noticeKey;
      toast("An archived or unavailable add-on was removed from this new order.");
    }
  }, [availableAddonKey, editing, selectedAddonKey, showModal]);

  const [phoneMatch, setPhoneMatch] = useState(null); // null = not searched, object = found, false = not found
  const [phoneLookupStatus, setPhoneLookupStatus] = useState("idle");
  const [loyaltyPreview, setLoyaltyPreview] = useState(null);
  const phoneLookupRequest = useRef(0);

  // The extra charges of the approved replacements chosen in the supply step.
  function supplyChargeFor(items) {
    if (editing) return 0;
    return (items || []).reduce((sum, item) => {
      const service = serviceTypes.find((candidate) => String(candidate.id) === String(item.service_type_id));
      if (!service) return sum;
      const recipe = serviceRecipe(supplyRecipes, supplyStock, selectedAddOnBranchId, item.service_type_id, supplyReplacements);
      return sum + supplyCharge(item.supplies, recipe, serviceLoads(item.weight_kg, service));
    }, 0);
  }

  function calcPrice(items, addons) {
    const serviceTotal = orderItemsTotal(items, serviceTypes) + supplyChargeFor(items);
    const weight = 0; // Bundle/excess pricing is now resolved per service item.
    if (false) return 0;

    // 🔥 BASE PRICE
    let laundryPrice = serviceTotal;

    // 🔥 EXCESS KG AFTER 8KG
    if (weight > BUNDLE_KG) {
      const excessKg = Math.ceil(weight - BUNDLE_KG);

      laundryPrice += excessKg * EXCESS_KG_PRICE;
    }

    // 🔥 ADD-ONS
    const addonTotal = Object.entries(addons || {}).reduce((sum, [id, qty]) => {
      const option = branchInventoryItems.find(item => String(item.id) === String(id));
      return sum + (Number(qty) || 0) * (Number(option?.unit_price) || 0);
    }, 0);
    return laundryPrice + addonTotal;
  }

  // A free load is one load of the first service at that service's own size.
  function freeLoadLabel() {
    const firstService = serviceTypes.find(service => String(service.id) === String(form.items[0]?.service_type_id));
    if (!firstService) return "load of the first service";
    return `${Number(firstService.bundle_kg) || 8} kg ${firstService.name} load`;
  }

  function loyaltyPrice(rawTotal, reward) {
    if (!reward) return rawTotal;
    if (reward.reward_type === "percentage_discount") {
      return Math.max(0, rawTotal * (100 - Number(reward.discount_percent || 0)) / 100);
    }
    // A free-load claim covers the standard base service only. Extra weight
    // and selected add-ons remain part of the order total.
    const firstService = serviceTypes.find(service => String(service.id) === String(form.items[0]?.service_type_id));
    return Math.max(0, rawTotal - Math.max(Number(firstService?.bundle_price ?? 0), 0));
  }

  function updateAddon(itemId, delta) {
    setForm((f) => {
      const addons = { ...f.addons };
      const newQty = (addons[itemId] || 0) + delta;
      if (newQty <= 0) {
        delete addons[itemId];
      } else {
        addons[itemId] = newQty;
      }
      return { ...f, addons };
    });
  }

  const loadData = useCallback(async (background = false, tableOnly = false) => {
    if (!background) {
      setLoading(true);
      setLoadError("");
    }

    if (tableOnly) setTableLoading(true);

    // Undo deadlines count from the moment the list was requested.
    const requestedAt = Date.now();
    const ordersQuery = getOrdersPage({
      page,
      pageSize: PAGE_SIZE,
      status: filter === "all" ? "" : filter,
      search: searchQuery,
    });
    const boardQuery = viewMode === "board"
      ? Promise.all(PROCESS_FLOW.map((stage) => (filter === "all" || filter === stage
        ? getOrdersPage({ page: 0, pageSize: BOARD_STAGE_LIMIT, status: stage, search: searchQuery })
        : Promise.resolve({ data: [], count: 0 }))))
      : null;
    // Awaited below inside the try; this only stops a failed board request
    // from being reported as unhandled when an earlier request fails first.
    boardQuery?.catch(() => {});

    try {
    const optional = (query) => Promise.resolve(query).catch(() => ({ data: [], error: true }));
    const [ordersRes, soapRes, servicesRes, branchesRes, recipesRes, stockRes, replacementsRes] = await Promise.all([
      ordersQuery,
      supabase.from("service_addon_items")
        .select("id, branch_id, service_type_id, unit_price, inventory_items(id, name, unit, current_stock, branch, branch_id, deleted_at)")
        .eq("is_active", true),
      supabase.from("service_types").select("*").eq("is_active", true).order("name"),
      supabase.from("branches").select("id, name").eq("is_active", true).order("name"),
      optional(supabase.from("service_inventory_requirements")
        .select("id, branch_id, service_type_id, inventory_item_id, quantity_per_load, allow_customer_own, allow_leave_out")
        .eq("is_active", true)),
      optional(supabase.from("inventory_items").select("id, name, unit, current_stock, category_id, branch_id, deleted_at")),
      optional(supabase.from("service_supply_replacements")
        .select("id, requirement_id, replacement_item_id, quantity_per_load, extra_charge_per_load, is_active")
        .eq("is_active", true)),
    ]);
    setSupplyRecipes(recipesRes.error ? [] : recipesRes.data || []);
    setSupplyStock(stockRes.error ? [] : stockRes.data || []);
    setSupplyReplacements(replacementsRes.error ? [] : replacementsRes.data || []);

    const error = soapRes.error || servicesRes.error || branchesRes.error;
    if (error) throw error;

    setOrders((ordersRes.data || []).map((order) => withUndoDeadline(order, requestedAt)));
    setTotalCount(Number(ordersRes.count || 0));
    if (boardQuery) {
      const stages = await boardQuery;
      setBoardColumns(Object.fromEntries(PROCESS_FLOW.map((stage, index) => [stage, {
        orders: (stages[index]?.data || []).map((order) => withUndoDeadline(order, requestedAt)), count: Number(stages[index]?.count || 0),
      }])));
    }
    setBranchRecords(branchesRes.data || []);
    setSoapItems((soapRes.data || []).map(option => ({
      id: option.id, branch_id: option.branch_id, service_type_id: option.service_type_id, unit_price: option.unit_price,
      inventory_item_id: option.inventory_items?.id, name: option.inventory_items?.name,
      unit: option.inventory_items?.unit, current_stock: option.inventory_items?.current_stock,
      inventory_branch_id: option.inventory_items?.branch_id,
      inventory_deleted_at: option.inventory_items?.deleted_at,
    })).filter(option => option.inventory_item_id));
    setServiceTypes(servicesRes.data || []);
    } catch (error) {
      if (!background) setLoadError(error.message || "Unable to load order data.");
      else console.error("Background order refresh failed:", error);
    } finally {
      if (!background) setLoading(false);
      if (tableOnly) setTableLoading(false);
    }
  }, [page, filter, searchQuery, viewMode]);

  const [correctionNow, setCorrectionNow] = useState(() => Date.now());
  const correctionDeadline = !isAdmin ? correctionOrder?.undo_until : null;
  useEffect(() => {
    if (!correctionDeadline) return undefined;
    setCorrectionNow(Date.now());
    const timer = window.setInterval(() => setCorrectionNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [correctionDeadline]);
  const correctionSecondsLeft = correctionDeadline ? undoSecondsLeft(correctionOrder, correctionNow) : null;
  useEffect(() => {
    if (correctionSecondsLeft !== 0 || updatingOrderId) return;
    setCorrectionOrder(null);
    setCorrectionTarget("");
    setCorrectionReason("");
    toast.error("Your undo time ran out before the correction was confirmed. Ask an administrator to move this order back.");
    loadData(true);
  }, [correctionSecondsLeft, updatingOrderId, loadData]);

  useEffect(() => {
    const isInitialLoad = !hasLoadedOrders.current;
    const isPaginationRefresh = paginationRefresh.current;
    const isFilterRefresh = filterRefresh.current;
    hasLoadedOrders.current = true;
    paginationRefresh.current = false;
    filterRefresh.current = false;
    loadData(!isInitialLoad, isPaginationRefresh || isFilterRefresh);
  }, [loadData]); // ✅ FIXED // ✅ ADD page

  // Realtime: refresh when orders, customers, or inventory change
  useRealtime(["orders", "order_items", "customers", "inventory_items", "service_addon_items"], () => loadData(true));
  useEffect(() => {
    async function loadSettings() {
      const { data, error } = await supabase
        .from("settings")
        .select("*")
        .single();

      if (!error && data) {
        setSettings(data);
      }
    }

    loadSettings();
  }, []);

  useRealtime(["settings"], async () => {
    const { data } = await supabase.from("settings").select("*").single();

    if (data) setSettings(data);
  });

  function goToPage(nextPage) {
    if (nextPage === page || nextPage < 0 || nextPage >= totalPages) return;
    paginationRefresh.current = true;
    setPage(nextPage);
  }

  function changeStatusFilter(nextFilter) {
    if (nextFilter === filter || tableLoading) return;
    filterRefresh.current = true;
    setTableLoading(true);
    setPage(0);
    setFilter(nextFilter);
  }

  function updateServiceItem(index, changes) {
    setForm((current) => {
      const items = current.items.map((item, itemIndex) => itemIndex === index ? { ...item, ...changes } : item);
      const selectedIds = new Set(items.map((item) => String(item.service_type_id)).filter(Boolean));
      const selectedBranchId = resolveBranchId(branchRecords, isAdmin ? current.branch : branch);
      const availableIds = new Set(getAvailableOrderAddons(soapItems, selectedBranchId, selectedIds).map(option => String(option.id)));
      const addons = Object.fromEntries(Object.entries(current.addons).filter(([id]) => availableIds.has(String(id))));
      return { ...current, items, addons };
    });
  }

  function addServiceItem() {
    setForm((current) => ({ ...current, items: [...current.items, { service_type_id: "", weight_kg: "", quantity: "1" }] }));
  }

  function removeServiceItem(index) {
    setForm((current) => {
      if (current.items.length === 1) return current;
      const items = current.items.filter((_, itemIndex) => itemIndex !== index);
      const selectedIds = new Set(items.map((item) => String(item.service_type_id)).filter(Boolean));
      const selectedBranchId = resolveBranchId(branchRecords, isAdmin ? current.branch : branch);
      const availableIds = new Set(getAvailableOrderAddons(soapItems, selectedBranchId, selectedIds).map(option => String(option.id)));
      const addons = Object.fromEntries(Object.entries(current.addons).filter(([id]) => availableIds.has(String(id))));
      return { ...current, items, addons };
    });
  }

  function openNew() {
    phoneLookupRequest.current += 1;
    setEditing(null);
    setForm({
      customer_id: "",
      customer_phone: "",
      customer_name: "",
      customer_email: "",
      items: [{ service_type_id: "", weight_kg: "", quantity: "1" }],
      payment_method: "cash",
      payment_status: "unpaid",
      amount_paid: "",
      branch: branchNames[0] || "",
      addons: {},
    });
    setPhoneMatch(null);
    setPhoneLookupStatus("idle");
    setLoyaltyPreview(null);
    orderRequestId.current = globalThis.crypto.randomUUID();
    setShowModal(true);
  }

  function openEdit(order) {
    phoneLookupRequest.current += 1;
    setEditing(order);
    setForm({
      customer_id: order.customer_id || "",
      customer_phone: order.customers?.phone || "",
      customer_name: order.customers?.name || "",
      customer_email: order.customers?.email || "",
      items: order.order_items?.length ? order.order_items.map((item) => ({ service_type_id: item.service_type_id || "", weight_kg: item.weight_kg ?? "", quantity: item.quantity ?? "1" })) : [{ service_type_id: order.service_type_id || "", weight_kg: order.weight_kg ?? "", quantity: "1" }],
      payment_method: "cash",
      payment_status: order.payment_status,
      branch: order.branch || "",
      amount_paid:
        order.amount_paid ??
        (order.payment_status === "paid"
          ? order.total_price
          : order.payment_status === "partial"
            ? Math.ceil(order.total_price * 0.5)
            : ""),
      addons: order.addons || {},
    });
    setPhoneMatch(order.customers ? order.customers : null);
    setPhoneLookupStatus(order.customers ? "found" : "idle");
    setLoyaltyPreview(null);
    setShowModal(true);
  }

  async function lookupPhone(phone) {
    if (!phone || phone.length < 4) {
      phoneLookupRequest.current += 1;
      setPhoneMatch(null);
      setPhoneLookupStatus("idle");
      setLoyaltyPreview(null);
      return;
    }
    const requestId = ++phoneLookupRequest.current;
    setPhoneMatch(null);
    setPhoneLookupStatus("checking");
    setLoyaltyPreview(null);
    // Check the central customer directory. Only branch-visible customer details
    // are returned to staff, but a matching phone is still never duplicated.
    let result;
    try {
      result = await lookupCustomerByPhone(phone);
    } catch (error) {
      if (requestId !== phoneLookupRequest.current) return;
      setPhoneLookupStatus("error");
      toast.error(error.message || "Unable to check the customer record");
      return;
    }
    if (requestId !== phoneLookupRequest.current) return;
    const data = result.customer || null;
    setLoyaltyPreview(result.loyalty?.nextReward || null);
    if (data) {
      setPhoneMatch(data);
      setPhoneLookupStatus("found");
      setForm((f) => ({
        ...f,
        customer_id: data.id,
        customer_name: data.name,
        customer_email: data.email || "",
      }));
    } else {
      setPhoneMatch(result.exists ? { exists: true, crossBranch: true } : false);
      setPhoneLookupStatus(result.exists ? "found" : "new");
      setForm((f) => ({
        ...f,
        customer_id: "",
        customer_name: "",
        customer_email: "",
      }));
    }
  }

  async function handleSubmit(e) {
    e.preventDefault();
    if (savingOrder) return;
    if (phoneLookupStatus === "checking") {
      return toast.error("Please wait while the customer record is checked.");
    }
    if (phoneLookupStatus === "error") {
      return toast.error("Customer checking failed. Re-enter the phone number and try again.");
    }
    if (editing?.order_items?.length) {
      return toast.error("Service items are locked after placement. Cancel and recreate the order if its services must change.");
    }
    if (!form.customer_phone.trim())
      return toast.error("Phone number is required");
    if (!isValidPhilippineMobile(form.customer_phone))
      return toast.error("Phone number must start with 09 and contain exactly 11 digits");
    if (!form.customer_name.trim())
      return toast.error("Customer name is required");
    if (!form.items?.length || form.items.some((item) => !validServiceItem(item, serviceTypes.find((service) => String(service.id) === String(item.service_type_id)))))
      return toast.error("Choose a service and enter its required weight or quantity.");
    if (isAdmin && !form.branch)
      return toast.error("Please assign this order to a branch");
    if (!editing) {
      const supplyProblem = supplyServices
        .map((service) => supplyChoiceProblem(service.choices, service.recipe, service.loads))
        .find(Boolean);
      if (supplyProblem) return toast.error(supplyProblem);
    }

    const totalWeight = form.items.reduce((total, item) => total + (Number(item.weight_kg) || 0), 0);

    const addonEntries = Object.entries(form.addons).filter(
      ([, qty]) => qty > 0,
    );

    const availableAddOnIds = new Set(branchInventoryItems.map(item => String(item.id)));
    if (addonEntries.some(([id]) => !availableAddOnIds.has(String(id)))) {
      return toast.error("A selected add-on is no longer available for this branch or service. Refresh the order form or remove it, then try again.");
    }

    // Check stock for all add-ons
    if (!editing) {
      for (const [itemId, qty] of addonEntries) {
        const item = branchInventoryItems.find((i) => i.id === itemId);
        if (!item) return toast.error("A selected add-on is no longer available for this branch or service. Refresh the order form or remove it, then try again.");
        if (Number(item.current_stock) < Number(qty)) {
          return toast.error(
            `${item.name} only has ${item.current_stock} in stock!`,
          );
        }
      }
    }

    const rawTotal = calcPrice(form.items, form.addons);
    const total_price = loyaltyPrice(rawTotal, loyaltyPreview);
    const amountPaid = parseFloat(form.amount_paid) || 0;
    if (!editing && amountPaid > total_price) {
      return toast.error("Payment cannot be greater than the full order total.");
    }

    // Auto-derive payment status from amount paid
    const payment_status =
      amountPaid <= 0
        ? "unpaid"
        : amountPaid >= total_price
          ? "paid"
          : "partial";

    const payload = {
      customer_id: form.customer_id || null,
      items: form.items,
      service_type_id: form.items[0]?.service_type_id || null,
      weight_kg: totalWeight || null,
      total_price,
      addons: form.addons, // ✅ now supported
      client_request_id: orderRequestId.current,
      ...(!editing && {
        payment_method: "cash",
        payment_status,
        amount_paid: amountPaid,
      }),
      ...(isAdmin && { branch: form.branch }),

      ...(!editing && { status: "received" }),
    };

    setSavingOrder(true);
    let error, orderData;
    if (editing) {
      ({ error } = await supabase
        .from("orders")
        .update(payload)
        .eq("id", editing.id));
    } else {
      try {
        const result = await createBranchOrder({
          branch: isAdmin ? form.branch : undefined,
          bundleKg: BUNDLE_KG,
          customer: {
            name: form.customer_name.trim(),
            phone: form.customer_phone.trim(),
            email: form.customer_email.trim(),
          },
          // Each service carries only the supplies changed for this customer.
          order: {
            ...payload,
            items: form.items.map(({ supplies, ...item }) => {
              const recipe = serviceRecipe(supplyRecipes, supplyStock, selectedAddOnBranchId, item.service_type_id, supplyReplacements);
              const changes = supplyChoicesPayload(supplies, recipe);
              return changes.length ? { ...item, supplies: changes } : item;
            }),
          },
          addons: form.addons,
          clientRequestId: orderRequestId.current,
          loyaltyRewardId: null,
        });
        orderData = result.data;
      } catch (createError) {
        error = { message: createError.message };
      }
    }

    if (error) {
      setSavingOrder(false);
      return toast.error(error.message);
    }

    // Send order received email for new orders
    if (
      !editing &&
      orderData &&
      (form.customer_email.trim() || phoneMatch?.email)
    ) {
      const email = form.customer_email.trim() || phoneMatch?.email;
      sendOrderReceivedEmail(
        orderData.id,
        orderData.order_number,
        form.customer_name.trim(),
        email,
        form.items.map((item) => serviceTypes.find((service) => String(service.id) === String(item.service_type_id))?.name || "Laundry service").join(", "),
        totalWeight,
        total_price,
        orderData.estimated_ready_at,
        isAdmin,
        supplyServices.flatMap((service) => service.recipe
          .filter((line) => service.choices?.[line.requirementId]?.choice && service.choices[line.requirementId].choice !== "default")
          .map((line) => {
            const choice = service.choices[line.requirementId];
            const used = choice.choice === "substitute"
              ? service.recipe.find((entry) => entry.requirementId === line.requirementId)?.replacements
                .find((option) => option.replacementId === String(choice.replacementId))?.item.name || "another item"
              : choice.choice === "customer_own" ? "your own" : "not used";
            return `${line.item.name}: ${used}`;
          })),
      );
    }

    toast.success(editing ? "Order updated!" : "Order created!");
    setShowModal(false);
    await loadData(true);
    setSavingOrder(false);
  }

  async function completePaymentAndRelease() {
    if (!selectedOrder) return;

    const total = Number(selectedOrder.total_price) || 0;

    // ✅ same fallback logic
    const paid =
      Number(selectedOrder.amount_paid) ||
      (selectedOrder.payment_status === "partial"
        ? total * 0.5
        : selectedOrder.payment_status === "paid"
          ? total
          : 0);

    const pay = Math.max(0, total - paid);

    if (pay <= 0) return toast.error("Enter valid amount");

    const newTotalPaid = paid + pay;

    if (newTotalPaid < total) {
      return toast.error("Full payment required before release");
    }

    setUpdatingOrderId(selectedOrder.id);
    try {
      await settleAndReleaseBranchOrder(selectedOrder.id);
    } catch (transitionError) {
      toast.error(transitionError.message || "Unable to release the order");
      setUpdatingOrderId(null);
      return;
    }

    toast.success("Order released successfully");

    setShowPaymentModal(false);
    setSelectedOrder(null);
    await loadData(true);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    setUpdatingOrderId(null);
  }

  function openAdditionalPayment(order) {
    const remaining = Math.max(0, Number(order.total_price || 0) - Number(order.amount_paid || 0));
    if (remaining <= 0) return toast.error("This order is already fully paid.");
    setSelectedOrder(order);
    setAdditionalPayment({ amount: "", paymentMethod: "cash" });
    setShowAdditionalPaymentModal(true);
  }

  function staffPaymentWindowMinutes() {
    const minutes = Number(settings?.staff_payment_correction_minutes);
    return Number.isInteger(minutes) && minutes >= 1 ? minutes : 10;
  }

  async function openPaymentCorrection(order) {
    setPaymentCorrection({ order, entries: null, paymentId: "", correctAmount: "", reason: "" });
    const { data, error } = await supabase
      .from("payments")
      .select("id, amount, paid_at, created_at, source, received_by_staff_id, corrects_payment_id")
      .eq("order_id", order.id)
      .order("paid_at", { ascending: true });
    if (error) {
      setPaymentCorrection(null);
      return toast.error(error.message || "Unable to load the order's payments.");
    }
    // Staff may correct only a payment they recorded, within the Staff payment
    // correction window from Settings. The database checks this again.
    const windowMinutes = staffPaymentWindowMinutes();
    const entries = isAdmin ? (data || []) : (data || []).filter((entry) => !entry.corrects_payment_id
      && entry.received_by_staff_id === staffId
      && Date.now() - new Date(entry.created_at).getTime() <= windowMinutes * 60_000);
    if (!entries.length) {
      setPaymentCorrection(null);
      return toast.error(isAdmin
        ? "This order has no recorded payments to correct."
        : `You can correct only a payment you recorded in the last ${windowMinutes} minute${windowMinutes === 1 ? "" : "s"}. Ask an administrator to correct this payment.`);
    }
    setPaymentCorrection((current) => current && ({ ...current, entries, paymentId: entries.length === 1 ? entries[0].id : "" }));
  }

  async function savePaymentCorrection() {
    if (!paymentCorrection || savingCorrection) return;
    const { order, entries, paymentId, correctAmount, reason } = paymentCorrection;
    const entry = (entries || []).find((item) => item.id === paymentId);
    const amount = Number(correctAmount);
    if (!entry) return toast.error("Choose the payment to correct.");
    if (correctAmount === "" || !Number.isFinite(amount) || amount < 0) return toast.error("Enter the correct amount (0 or more).");
    if (Math.abs(amount - Number(entry.amount)) < 0.005) return toast.error("The correct amount is the same as the recorded amount.");
    const newPaid = Number(order.amount_paid || 0) - Number(entry.amount) + amount;
    if (newPaid > Number(order.total_price || 0) + 0.005) return toast.error(`The corrected payments would be more than the order total of ${peso(order.total_price)}.`);
    if (!reason.trim()) return toast.error("Enter the reason for the correction.");
    setSavingCorrection(true);
    try {
      await correctOrderPayment(entry.id, amount, reason.trim());
      toast.success(`Payment corrected. Amount paid is now ${peso(newPaid)}.`);
      setPaymentCorrection(null);
      await loadData(true);
    } catch (error) {
      toast.error(error.message || "Unable to correct the payment.");
    } finally {
      setSavingCorrection(false);
    }
  }

  async function recordAdditionalPayment() {
    if (!selectedOrder) return;
    const amount = Number(additionalPayment.amount);
    const remaining = Math.max(0, Number(selectedOrder.total_price || 0) - Number(selectedOrder.amount_paid || 0));
    if (!Number.isFinite(amount) || amount <= 0) return toast.error("Enter a payment amount greater than zero.");
    if (amount > remaining + 0.005) return toast.error(`Payment cannot exceed the ₱${remaining.toLocaleString()} remaining balance.`);

    setRecordingPayment(true);
    try {
      await collectBranchOrderPayment(selectedOrder.id, amount, additionalPayment.paymentMethod);
      toast.success(`₱${amount.toLocaleString()} payment recorded.`);
      setShowAdditionalPaymentModal(false);
      setSelectedOrder(null);
      await loadData(true);
    } catch (error) {
      toast.error(error.message || "Unable to record the payment.");
    } finally {
      setRecordingPayment(false);
    }
  }

  async function updateStatus(order, newStatus, correctionNote = "", releaseConfirmed = false) {
    lastStageError.current = "";
    if (newStatus === "released" && !releaseConfirmed) {
      const total = Number(order.total_price) || 0;

      // ✅ handle downpayment / partial safely
      const paid =
        Number(order.amount_paid) ||
        (order.payment_status === "paid"
          ? total
          : order.payment_status === "partial"
            ? total * 0.5
            : 0);

      const remaining = total - paid;

      if (remaining > 0) {
        setSelectedOrder(order);
        setShowPaymentModal(true);
        return;
      }

      setReleaseConfirmationOrder(order);
      return;
    }

    setUpdatingOrderId(order.id);
    let transition = null;
    try {
      if (!correctionNote && ["on_process", "ready"].includes(newStatus) && order.order_items?.length) {
        await transitionAllOrderServiceItems(order.id, newStatus);
      } else if (PROCESS_FLOW.includes(newStatus) || newStatus === "released") {
        transition = await transitionBranchOrder(order.id, newStatus, correctionNote, newStatus === "released");
      } else {
        const { error } = await supabase
          .from("orders")
          .update({ status: newStatus, picked_up_at: newStatus === "released" ? new Date().toISOString() : null, updated_at: new Date().toISOString() })
          .eq("id", order.id);
        if (error) throw error;
      }
    } catch (error) {
      lastStageError.current = error.message || "";
      toast.error(error.message || "Unable to update the order stage");
      setUpdatingOrderId(null);
      return false;
    }

    toast.success(`Status → ${STATUS_LABELS[newStatus]}`);

    // Moved back from Ready for Pick-up: the server emailed a correction if
    // the customer had been emailed that the order is ready.
    if (order.status === "ready" && newStatus === "on_process") reportReadyCorrection(order, transition?.readyCorrection);

    if (newStatus === "ready") {
      if (String(order.customers?.email || "").trim()) {
        // When the email fails, staff get the same reminder to call the customer.
        sendReadyEmail(order, order.customers.name, order.customers.email, isAdmin).then((sent) => {
          if (!sent) setManualPickupReminder({ ...order, emailFailed: true });
        });
      } else {
        setManualPickupReminder(order);
      }
    }

    await loadData(true);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    setUpdatingOrderId(null);
    return true;
  }

  async function confirmFullyPaidRelease() {
    if (!releaseConfirmationOrder) return;
    const released = await updateStatus(releaseConfirmationOrder, "released", "", true);
    if (released) setReleaseConfirmationOrder(null);
  }
  async function advanceStatus(order) {
    if (updatingOrderId === order.id) return;
    const idx = PROCESS_FLOW.indexOf(order.status);
    if (idx < 0 || idx >= PROCESS_FLOW.length - 1) return;
    updateStatus(order, PROCESS_FLOW[idx + 1]);
  }

  function canDropIntoStage(order, targetStatus) {
    const currentIndex = PROCESS_FLOW.indexOf(order?.status);
    const targetIndex = PROCESS_FLOW.indexOf(targetStatus);
    if (currentIndex < 0 || targetIndex < 0 || Math.abs(targetIndex - currentIndex) !== 1) return false;
    // Dragging a card back is a correction: the same rule as "Move back".
    return targetIndex > currentIndex || canMoveBack(order);
  }

  // The order's latest state, because the list on screen can be up to 30
  // seconds old. Falls back to what is on screen if the check itself fails
  // (the server still checks when the correction is saved).
  async function latestOrder(order) {
    try {
      const requestedAt = Date.now();
      const result = await getOrdersPage({ page: 0, pageSize: 10, search: order.order_number });
      const fresh = (result.data || []).find((row) => row.id === order.id);
      return fresh ? withUndoDeadline(fresh, requestedAt) : order;
    } catch {
      return order;
    }
  }

  // Why this correction can no longer be made, in words someone can act on;
  // null when it still can. `shownStatus` is the stage the person saw.
  function correctionProblem(current, shownStatus) {
    if (current.status !== shownStatus) {
      return `${current.order_number} is now ${STATUS_LABELS[current.status] || current.status}. Someone changed it in the meantime, so nothing was changed. Check the order again.`;
    }
    if (!isAdmin) {
      rememberUndo(current);
      const status = moveBackInfo(current, Date.now());
      if (!status.allowed) return status.message;
    }
    return null;
  }

  // Before the correction box opens, and again before it is saved, the order
  // is checked: someone else may have worked on it, or the undo time may have
  // ended. Then the reason is shown at once and the list is refreshed.
  async function openCorrection(order, targetStatus) {
    setDragOrder(null);
    const current = await latestOrder(order);
    const problem = correctionProblem(current, order.status);
    if (problem) {
      toast.error(problem);
      loadData(true);
      return;
    }
    setCorrectionOrder(current);
    setCorrectionTarget(targetStatus);
    setCorrectionReason("");
  }

  // Tells staff what the customer now knows after an order marked ready by
  // mistake was moved back, and reminds them to call when email did not do it.
  function reportReadyCorrection(order, correction) {
    if (correction?.status === "sent") {
      toast.success(`Correction email sent to ${correction.to}: the customer now knows the order is not ready yet.`, { duration: 6000 });
    } else if (correction?.status === "failed") {
      toast.error(`The correction email${correction.to ? ` to ${correction.to}` : ""} could not be sent. Call the customer. ${retryNote(isAdmin)}`, { duration: 9000 });
      setManualPickupReminder({ ...order, reminder: "correction_failed" });
    } else {
      // No ready email reached the customer, but someone may have told them
      // by phone (customers without email get a call reminder when ready).
      setManualPickupReminder({ ...order, reminder: "correction_manual" });
    }
  }

  function closeCorrection() {
    setCorrectionOrder(null);
    setCorrectionTarget("");
    setCorrectionReason("");
  }

  async function confirmCorrection(event) {
    event.preventDefault();
    if (!correctionOrder || !correctionTarget || !correctionReason.trim()) {
      return toast.error("Please provide a reason for this correction");
    }
    const shown = correctionOrder;
    const problem = correctionProblem(await latestOrder(shown), shown.status);
    if (problem) {
      closeCorrection();
      toast.error(problem);
      loadData(true);
      return;
    }
    const changed = await updateStatus(shown, correctionTarget, correctionReason.trim());
    if (changed) {
      closeCorrection();
      toast.success("Order stage corrected and recorded in history");
    } else if (/only an administrator can correct this order now|one stage forward or one stage backward/i.test(lastStageError.current)) {
      // The order changed in the moment between the check and the save: close
      // the box and show the current list.
      closeCorrection();
      loadData(true);
    }
  }

  function handleDragStart(event, order) {
    // Only active, forward-movable orders can be dragged. This preserves the
    // sequential Received → On Process → Ready workflow.
    if (updatingOrderId === order.id || PROCESS_FLOW.indexOf(order.status) < 0) {
      event.preventDefault();
      return;
    }
    setDragOrder(order);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", order.id);
  }

  function handleDragEnd() {
    setDragOrder(null);
  }

  function handleDragOver(event, targetStatus) {
    if (!canDropIntoStage(dragOrder, targetStatus)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
  }

  function handleDrop(event, targetStatus) {
    event.preventDefault();
    const order = dragOrder;
    setDragOrder(null);
    if (!canDropIntoStage(order, targetStatus)) return;
    if (PROCESS_FLOW.indexOf(targetStatus) < PROCESS_FLOW.indexOf(order.status)) {
      openCorrection(order, targetStatus);
    } else {
      updateStatus(order, targetStatus);
    }
  }

  function openCancellation(order) {
    setCancellingOrder(order);
    setCancellationReason("");
  }

  async function confirmCancellation() {
    if (!cancellationReason.trim()) return toast.error("Please enter a cancellation reason");
    if (!cancellingOrder || isCancelling) return;
    setIsCancelling(true);
    try {
      const result = await cancelBranchOrder(cancellingOrder.id, cancellationReason.trim());
      const refunded = Number(result?.data?.refunded_amount) || 0;
      toast.success(refunded > 0
        ? `Order cancelled. Return ₱${refunded.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} cash to the customer; the refund is recorded.`
        : "Order cancelled and branch inventory restored");
      setCancellingOrder(null);
      setCancellationReason("");
      loadData(true);
    } catch (error) {
      toast.error(error.message);
    } finally {
      setIsCancelling(false);
    }
  }

  function toggleView(mode) {
    setViewMode(mode);
  }

  // Staff may undo only their own most recent stage change within the undo
  // window; the database enforces it, and the option is hidden otherwise.
  function canMoveBack(order) {
    return isAdmin || canStaffUndoStage(order, { staffId, now: clock });
  }

  // Whether this person may move the order back now, and if not, why.
  function moveBackInfo(order, now = clock) {
    if (isAdmin) return { allowed: true };
    return moveBackStatus(order, {
      staffId, now, rememberedDeadline: undoMemory.current.get(order.id), undoSeconds: settings?.status_undo_seconds,
    });
  }

  const filtered = orders;

  const changedRows = useChangedRows(filtered);
  // "Change supplies" on a service that has not started: the same supply step,
  // for that one service, starting from what was recorded.
  function openSupplyEdit(order, item) {
    setSupplyEdit({ order, item, choices: choicesFromRecorded(item.order_item_supplies) });
  }
  const supplyEditService = supplyEdit ? (() => {
    const service = serviceTypes.find((candidate) => String(candidate.id) === String(supplyEdit.item.service_type_id));
    return {
      index: 0,
      label: supplyEdit.item.service_name_snapshot || service?.name || "Service",
      recipe: serviceRecipe(supplyRecipes, supplyStock, supplyEdit.order.branch_id, supplyEdit.item.service_type_id, supplyReplacements),
      loads: Number(supplyEdit.item.loads) || 1,
      weightEntered: true,
      choices: supplyEdit.choices,
    };
  })() : null;
  async function saveSupplyEdit() {
    if (!supplyEdit || savingSupplyEdit) return;
    // Supplies still counted from this order are given back first, so the
    // replacement's own stock is the only limit worth checking here.
    const problem = supplyChoiceProblem(supplyEditService.choices, supplyEditService.recipe, supplyEditService.loads);
    if (problem) return toast.error(problem.replace("In Step 3, ", "").replace(/^./, (letter) => letter.toUpperCase()));
    setSavingSupplyEdit(true);
    try {
      const result = await updateOrderItemSupplies(supplyEdit.item.id, supplyChoicesPayload(supplyEditService.choices, supplyEditService.recipe));
      const newTotal = Number(result?.data?.total_price);
      toast.success(Number.isFinite(newTotal) ? `Supplies updated. The order total is now ${peso(newTotal)}.` : "Supplies updated.");
      setSupplyEdit(null);
      loadData(true);
    } catch (supplyError) {
      toast.error(supplyError.message || "The supplies could not be changed.");
    } finally {
      setSavingSupplyEdit(false);
    }
  }

  useEscapeToClose(showModal, () => setShowModal(false));
  useEscapeToClose(Boolean(supplyEdit), () => !savingSupplyEdit && setSupplyEdit(null));
  useEscapeToClose(Boolean(correctionOrder), () => !updatingOrderId && setCorrectionOrder(null));
  useEscapeToClose(Boolean(paymentCorrection), () => !savingCorrection && setPaymentCorrection(null));
  useEscapeToClose(showAdditionalPaymentModal, () => !recordingPayment && setShowAdditionalPaymentModal(false));
  useEscapeToClose(showPaymentModal, () => updatingOrderId !== selectedOrder?.id && setShowPaymentModal(false));
  useEscapeToClose(Boolean(cancellingOrder), () => !isCancelling && setCancellingOrder(null));
  // Registered last so it sits on top: its own Escape handler closes it, and this keeps the dialog beneath open.
  useEscapeToClose(Boolean(manualPickupReminder), () => setManualPickupReminder(null));
  if (showPageLoader) return <PageLoader label="Loading orders…" />;
  if (loadError) return <PageError message={loadError} onRetry={loadData} />;

  return (
    <>
      {/* Toolbar */}
      <div className="garment-toolbar">
        <div className="garment-filters">
          {STATUS_FILTERS.map((s) => (
            <button
              key={s}
              type="button"
              className={`garment-filter-btn ${filter === s ? "active" : ""}`}
              onClick={() => changeStatusFilter(s)}
              disabled={tableLoading}
              aria-pressed={filter === s}
            >
              {s !== "all" && (
                <span className="garment-filter-icon">{STATUS_ICONS[s]}</span>
              )}
              {s === "all" ? "All" : STATUS_LABELS[s]}
            </button>
          ))}
        </div>
        <div className="garment-toolbar-actions">
          <div className="search-box">
            <SearchStatusIcon searching={searching} />
            <input autoComplete="off"
              placeholder="Search orders…"
              aria-label="Search by order number or customer name"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
            />
          </div>
          <div className="view-toggle">
            <button
              type="button"
              className={`view-toggle-btn ${viewMode === "table" ? "active" : ""}`}
              onClick={() => toggleView("table")}
              title="Table view"
              aria-label="Use table view"
              aria-pressed={viewMode === "table"}
            >
              <List size={16} />
            </button>
            <button
              type="button"
              className={`view-toggle-btn ${viewMode === "board" ? "active" : ""}`}
              onClick={() => toggleView("board")}
              title="Board view"
              aria-label="Use board view"
              aria-pressed={viewMode === "board"}
            >
              <LayoutGrid size={16} />
            </button>
          </div>
          <button type="button" className="btn btn-primary" onClick={openNew}>
            <Plus size={18} /> New Order
          </button>
        </div>
      </div>

      {tableLoading && viewMode !== "table" && (
        <div className="filter-loading-notice" role="status" aria-live="polite">
          <InlineSkeleton label="Updating orders with the selected filter…" />
        </div>
      )}

      {/* Kanban Board */}
      {viewMode === "board" && (
        <div className="kanban-board">
          {PROCESS_FLOW.map((status) => {
            const columnOrders = boardColumns[status]?.orders || [];
            const columnTotal = boardColumns[status]?.count ?? columnOrders.length;
            return (
              <div
                key={status}
                className={`kanban-column ${dragOrder && canDropIntoStage(dragOrder, status) ? "drag-active" : ""}`}
                data-stage={status}
                onDragOver={(event) => handleDragOver(event, status)}
                onDrop={(event) => handleDrop(event, status)}
              >
                <div className="kanban-column-header">
                  <div className="kanban-column-title">
                    <span className="kanban-column-icon">
                      {STATUS_ICONS[status]}
                    </span>
                    <span>{STATUS_LABELS[status]}</span>
                    <span className="kanban-count">{columnTotal.toLocaleString()}</span>
                  </div>
                </div>
                <div className="kanban-cards">
                  {columnOrders.length === 0 ? (
                    <div className="kanban-empty">No orders</div>
                  ) : (
                    columnOrders.map((order) => {
                      return (
                        <div
                          key={order.id}
                          className={`kanban-card ${dragOrder?.id === order.id ? "is-dragging" : ""}`}
                          draggable={updatingOrderId !== order.id && PROCESS_FLOW.includes(order.status)}
                          onDragStart={(event) => handleDragStart(event, order)}
                          onDragEnd={handleDragEnd}
                        >
                          <div className="kanban-card-header">
                            <span className="kanban-order-num">
                              #{order.order_number}
                            </span>
                            <span
                              className={`kanban-payment-badge badge-${order.payment_status}`}
                            >
                              {order.payment_status}
                            </span>
                          </div>
                          <div className="kanban-card-customer">
                            <User size={11} />
                            <span>{order.customers?.name || "Walk-in"}</span>
                          </div>
                          {isAdmin && (
                            <div
                              style={{
                                fontSize: 11,
                                color: "var(--text-muted)",
                                marginTop: 4,
                              }}
                            >
                              Branch: {order.branch || "Unassigned"}
                            </div>
                          )}
                          <div className="kanban-card-details">
                            <button
                              type="button"
                              className="order-services-trigger order-services-trigger-board"
                              draggable={false}
                              aria-expanded={expandedServicesOrderId === order.id}
                              aria-controls={`order-services-board-${order.id}`}
                              onMouseDown={(event) => event.stopPropagation()}
                              onDragStart={(event) => event.preventDefault()}
                              onClick={(event) => {
                                event.stopPropagation();
                                setExpandedServicesOrderId((current) => current === order.id ? null : order.id);
                              }}
                            >
                              <span>{order.order_items?.length ? `${order.order_items.length} service${order.order_items.length === 1 ? '' : 's'}` : "View service"}</span>
                              <ChevronDown size={14} aria-hidden="true" />
                            </button>
                            <span className="kanban-card-price">
                              {"\u20B1"}
                              {(Number(order.total_price) || 0).toLocaleString(
                                undefined,
                                {
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                },
                              )}
                            </span>
                          </div>
                          {expandedServicesOrderId === order.id && (
                            <OrderServicesDetail order={order} id={`order-services-board-${order.id}`} onChangeSupplies={openSupplyEdit} />
                          )}
                          {!["ready", "released", "cancelled"].includes(order.status) && (
                            <div className="kanban-timer-row">
                              <span className="timer-pill live"><Clock size={10} /> Ready by {formatOrderEta(order)}</span>
                            </div>
                          )}
                          {isOrderOverdue(order) && (
                            <div className="kanban-order-alert"><TriangleAlert size={11} /> ETA overdue</div>
                          )}
                          {order.eta_revised_at && <div className="kanban-order-note">ETA revised after correction</div>}
                          <div className="kanban-card-actions">
                            {PROCESS_FLOW.includes(order.status) && order.status !== "received" && canMoveBack(order) && (
                              <button
                                className="btn-icon"
                                disabled={updatingOrderId === order.id}
                                title={`Move back to ${STATUS_LABELS[PROCESS_FLOW[PROCESS_FLOW.indexOf(order.status) - 1]]}`}
                                onClick={() => openCorrection(order, PROCESS_FLOW[PROCESS_FLOW.indexOf(order.status) - 1])}
                              >
                                <RotateCcw size={12} />
                              </button>
                            )}
                            {PROCESS_FLOW.includes(order.status) && order.status !== "ready" && (
                              <button
                                className="btn-icon"
                                disabled={updatingOrderId === order.id}
                                title={order.status === "received" ? "Start Processing" : "Mark Ready for Pickup"}
                                onClick={() => advanceStatus(order)}
                              >
                                {updatingOrderId === order.id ? <Loader2 size={12} className="button-spinner" /> : <ArrowRight size={12} />}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                  {columnTotal > columnOrders.length && (
                    <div className="kanban-empty">Showing the first {columnOrders.length} of {columnTotal.toLocaleString()}. Use the table view to see the rest.</div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Table */}
      {viewMode === "table" && (
        <div className="card" style={{ padding: 0 }}>
          <div className={`table-wrapper orders-table-wrapper ${tableLoading ? "is-refreshing" : ""}`}>
            <table className="orders-table">
              <thead>
                <tr>
                  <th>Order</th>
                  <th>Customer</th>
                  <th>Services</th>
                  <th>Status</th>
                  <th className="orders-column-amount">Amount</th>
                  <th className="orders-column-actions">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filtered.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="empty-state">
                      <p>{searchInput || filter !== "all" ? "No orders match the current search or status filter." : "No orders have been created yet."}</p>
                      {(searchInput || filter !== "all") && (
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setSearchInput(""); changeStatusFilter("all"); }}>
                          Clear filters
                        </button>
                      )}
                    </td>
                  </tr>
                ) : (
                  filtered.map((order) => {
                    const isFinal = ["released", "cancelled"].includes(order.status);
                    const balance = Math.max(0, Number(order.total_price || 0) - Number(order.amount_paid || 0));
                    const previousStage = PROCESS_FLOW[PROCESS_FLOW.indexOf(order.status) - 1];
                    const isUpdating = updatingOrderId === order.id;
                    return (
                    <Fragment key={order.id}>
                    <tr className={`orders-table-row ${expandedServicesOrderId === order.id ? "services-expanded" : ""} ${changedRows.has(order.id) ? "row-updated" : ""}`}>
                      <td data-label="Order" className="orders-cell-order">
                        <span className="order-number">{order.order_number}</span>
                        <span className="orders-cell-sub">{format(new Date(order.created_at), "MMM d, h:mm a")}</span>
                      </td>
                      <td data-label="Customer">
                        <span className="orders-cell-main">{order.customers?.name || "Walk-in"}</span>
                        {isAdmin && <span className="orders-cell-sub">{order.branch || "Unassigned"}</span>}
                      </td>
                      <td data-label="Services">
                        <button
                          type="button"
                          className="order-services-trigger"
                          aria-expanded={expandedServicesOrderId === order.id}
                          aria-controls={`order-services-table-${order.id}`}
                          aria-label={`${expandedServicesOrderId === order.id ? "Hide" : "View"} all services in order ${order.order_number}`}
                          title="View every service in this order"
                          onClick={() => setExpandedServicesOrderId((current) => current === order.id ? null : order.id)}
                        >
                          <span className="order-services-primary">
                            {serviceItemsForDisplay(order)[0].service_name_snapshot}
                          </span>
                          {serviceItemsForDisplay(order).length > 1 && (
                            <span className="order-services-count">+{serviceItemsForDisplay(order).length - 1}</span>
                          )}
                          <ChevronDown size={15} aria-hidden="true" />
                        </button>
                      </td>
                      <td data-label="Status">
                        <span className={`badge badge-${order.status}`}>{STATUS_LABELS[order.status]}</span>
                        {!isFinal && (
                          <>
                            <span className={`orders-cell-sub order-eta ${isOrderOverdue(order) ? "is-overdue" : ""}`}>
                              {isOrderOverdue(order) ? <TriangleAlert size={12} aria-hidden="true" /> : <Clock size={12} aria-hidden="true" />}
                              <span>{isOrderOverdue(order) ? "Overdue · " : "Ready "}{formatOrderEta(order)}</span>
                            </span>
                            {order.eta_revised_at && (
                              <span className="order-eta-revised" title="The estimate was revised after a stage correction">ETA updated</span>
                            )}
                          </>
                        )}
                      </td>
                      <td data-label="Amount" className="orders-column-amount">
                        <span className="orders-cell-main orders-amount">
                          {"₱"}
                          {(Number(order.total_price) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </span>
                        {order.status === "cancelled" && Number(order.refunded_amount) > 0
                          ? <span className="badge badge-cancelled" title="Cash paid for this order was refunded when it was cancelled">refunded ₱{Number(order.refunded_amount).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                          : <span className={`badge badge-${order.payment_status}`}>{order.payment_status}</span>}
                      </td>
                      <td data-card-actions className="orders-column-actions">
                        <div className="orders-row-actions">
                          {PROCESS_FLOW.includes(order.status) && order.status !== "ready" && (
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={isUpdating}
                              onClick={() => advanceStatus(order)}
                            >
                              {isUpdating ? <Loader2 size={14} className="button-spinner" /> : <ArrowRight size={14} aria-hidden="true" />}
                              {order.status === "received" ? "Start processing" : "Mark ready"}
                            </button>
                          )}
                          {order.status === "ready" && (
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={isUpdating}
                              aria-label={`Release ${order.order_number}`}
                              onClick={() => updateStatus(order, "released")}
                            >
                              {isUpdating ? <Loader2 size={14} className="button-spinner" /> : <CheckCircle2 size={14} />}
                              {balance > 0 ? "Collect & release" : "Release"}
                            </button>
                          )}
                          <RowActionsMenu
                            label={`More actions for ${order.order_number}`}
                            items={[
                              ...(!isFinal && balance > 0
                                ? [{ key: "payment", label: "Record payment", icon: Banknote, onSelect: () => openAdditionalPayment(order) }]
                                : []),
                              ...(PROCESS_FLOW.includes(order.status) && order.status !== "received"
                                ? [moveBackInfo(order).allowed
                                  ? { key: "move-back", label: `Move back to ${STATUS_LABELS[previousStage]}`, icon: RotateCcw, disabled: isUpdating, onSelect: () => openCorrection(order, previousStage) }
                                  : { key: "move-back", label: `Move back to ${STATUS_LABELS[previousStage]}`, hint: moveBackInfo(order).hint, icon: RotateCcw, disabled: true, onSelect: () => {} }]
                                : []),
                              ...(!isFinal
                                ? [{ key: "cancel", label: "Cancel order", icon: X, tone: "danger", onSelect: () => openCancellation(order) }]
                                : []),
                              ...(order.status !== "cancelled" && Number(order.amount_paid) > 0
                                ? [{ key: "correct-payment", label: "Correct payment", icon: PenLine, onSelect: () => openPaymentCorrection(order) }]
                                : []),
                            ]}
                          />
                          {isFinal && !(order.status !== "cancelled" && Number(order.amount_paid) > 0) && <span className="orders-cell-sub">No actions</span>}
                        </div>
                      </td>
                    </tr>
                    {expandedServicesOrderId === order.id && (
                      <tr className="order-services-expanded-row">
                        <td colSpan={6}>
                          <OrderServicesDetail order={order} id={`order-services-table-${order.id}`} onChangeSupplies={openSupplyEdit} />
                        </td>
                      </tr>
                    )}
                    </Fragment>
                    );
                  })
                )}
              </tbody>
            </table>
            {tableLoading && (
              <div className="orders-table-loading" role="status" aria-live="polite">
                <TableSkeleton label="Loading orders…" rows={5} columns={6} />
              </div>
            )}
          </div>
            <Pagination
              page={page}
              totalPages={totalPages}
              totalCount={totalCount}
              pageSize={PAGE_SIZE}
              onPageChange={goToPage}
              label="Orders pages"
              itemLabel="orders"
            />
        </div>
      )}

      {manualPickupReminder && (
        <div className="modal-overlay">
          <section className="order-correction-dialog manual-pickup-dialog" role="dialog" aria-modal="true" aria-labelledby="manual-pickup-title" aria-describedby="manual-pickup-description" onKeyDown={(event) => {
            if (event.key === "Escape") setManualPickupReminder(null);
            if (event.key === "Tab") event.preventDefault();
          }}>
            <h3 id="manual-pickup-title">{manualPickupReminder.reminder ? "Tell the customer it is not ready yet" : "Manually notify the customer"}</h3>
            {manualPickupReminder.reminder === "correction_failed" ? (
              <p id="manual-pickup-description">
                The "not ready yet" email to <strong>{manualPickupReminder.customers?.name || "this customer"}</strong> failed. Call them: order <strong>{manualPickupReminder.order_number}</strong> is not ready yet.
              </p>
            ) : manualPickupReminder.reminder === "correction_manual" ? (
              <p id="manual-pickup-description">
                If <strong>{manualPickupReminder.customers?.name || "this customer"}</strong> was told by phone that order <strong>{manualPickupReminder.order_number}</strong> is ready, call them again: it is not ready yet.
              </p>
            ) : (
              <p id="manual-pickup-description">
                <strong>{manualPickupReminder.customers?.name || "This customer"}</strong>{" "}
                {manualPickupReminder.emailFailed ? "could not be emailed." : "has no email address."}{" "}
                Call them: order <strong>{manualPickupReminder.order_number}</strong> is ready for pickup.
              </p>
            )}
            {manualPickupReminder.customers?.phone && <p>Phone: <strong>{manualPickupReminder.customers.phone}</strong></p>}
            <div className="order-correction-actions">
              <button type="button" className="btn btn-primary" autoFocus onClick={() => setManualPickupReminder(null)}>
                Done
              </button>
            </div>
          </section>
        </div>
      )}

      {correctionOrder && (
        <div className="modal-overlay" onMouseDown={() => !updatingOrderId && setCorrectionOrder(null)}>
          <section className="order-correction-dialog" role="dialog" aria-modal="true" aria-labelledby="correction-title" onMouseDown={(event) => event.stopPropagation()}>
            <div className="order-correction-icon"><RotateCcw size={22} /></div>
            <h3 id="correction-title">Correct order stage</h3>
            <p>
              <strong>{correctionOrder.order_number}</strong>: {STATUS_LABELS[correctionOrder.status]} → <strong>{STATUS_LABELS[correctionTarget]}</strong>
            </p>
            <StepHint steps={["Check the order", "Type the reason", "Confirm"]} />
            {correctionSecondsLeft !== null && (
              <p className="order-correction-countdown">
                Time left: <strong>{correctionSecondsLeft}</strong> second{correctionSecondsLeft === 1 ? "" : "s"}
              </p>
            )}
            <form onSubmit={confirmCorrection}>
              <label htmlFor="correction-reason">Reason</label>
              <textarea autoComplete="off"
                id="correction-reason"
                className="form-control"
                value={correctionReason}
                onChange={(event) => setCorrectionReason(event.target.value)}
                placeholder="Example: Order was marked ready by mistake"
                rows={3}
                required
                autoFocus
              />
              <InfoToggle label="What happens">The move is saved in the order history with your reason. The customer's estimated pickup time may change. If the customer was emailed that the order is ready, a "not ready yet" email is sent.</InfoToggle>
              <div className="order-correction-actions">
                <button type="button" className="btn btn-secondary" disabled={Boolean(updatingOrderId)} onClick={() => setCorrectionOrder(null)}>Keep current stage</button>
                <button type="submit" className="btn btn-primary" disabled={Boolean(updatingOrderId) || correctionSecondsLeft === 0}>
                  {updatingOrderId ? <><Loader2 size={16} className="button-spinner" /> Saving…</> : <><RotateCcw size={16} /> Confirm correction</>}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}

      {/* Modal */}
      {showModal && (
        <div className="modal-overlay" onClick={() => setShowModal(false)}>
          <div className="order-modal" role="dialog" aria-modal="true" aria-labelledby="order-modal-title" onClick={(e) => e.stopPropagation()}>
            <div className="order-modal-header">
              <div>
                <h3 id="order-modal-title">{editing ? "Edit Order" : "New Order"}</h3>
                <p>
                  {editing
                    ? `Order #${editing.order_number}`
                    : "Follow the guided steps to create the order"}
                </p>
              </div>
              <button className="btn-icon" type="button" aria-label="Close order form" onClick={() => setShowModal(false)}>
                <X size={20} />
              </button>
            </div>
            <form onSubmit={handleSubmit}>
              <div className="order-modal-body">
                {/* Section: Customer & Service */}
                <div className="order-section">
                  <div className="order-section-title">
                    <span className="order-step-number">Step 1</span>
                    <span>Check the customer <small>Enter the mobile number first</small></span>
                  </div>
                  <div className="form-row">
                    {false && serviceTypes.length > 0 && (
                      <div className="form-group">
                        <label htmlFor="order-service-type">Service Type *</label>
                        <select id="order-service-type"
                          className="form-control"
                          value={form.service_type_id}
                          onChange={(e) => setForm((f) => ({ ...f, service_type_id: e.target.value }))}
                          required={!editing}
                        >
                          <option value="">Select service</option>
                          {serviceTypes.map((service) => (
                            <option key={service.id} value={service.id}>
                              {service.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                    <div className="form-group">
                      <label htmlFor="order-customer-phone">Phone Number *</label>
                      <input id="order-customer-phone" autoComplete="off"
                        className="form-control"
                        placeholder="09171234567"
                        type="tel"
                        maxLength={11}
                        inputMode="numeric"
                        pattern="09[0-9]{9}"
                        value={form.customer_phone}
                        onChange={(e) => {
                          // REMOVE NON-NUMBERS
                          const phone = e.target.value
                            .replace(/\D/g, "")
                            .slice(0, 11);

                          setForm((f) => ({
                            ...f,
                            customer_phone: phone,
                          }));

                          if (phone.length === 11) {
                            lookupPhone(phone);
                          } else {
                            phoneLookupRequest.current += 1;
                            setPhoneMatch(null);
                            setPhoneLookupStatus("idle");
                            setLoyaltyPreview(null);

                            setForm((f) => ({
                              ...f,
                              customer_id: "",
                              customer_name: "",
                              customer_email: "",
                            }));
                          }
                        }}
                        required
                      />
                      <div className={`customer-check-status is-${phoneLookupStatus}`} role="status" aria-live="polite">
                        {phoneLookupStatus === "idle" && <><Search size={15} /><span>Enter an 11-digit Philippine mobile number to check customer records.</span></>}
                        {phoneLookupStatus === "checking" && <><Loader2 size={16} className="customer-check-spinner" /><span><strong>Checking customer records…</strong><small>Looking for an existing account</small></span></>}
                        {phoneLookupStatus === "found" && phoneMatch?.id && <><CheckCircle2 size={16} /><span><strong>Existing customer found</strong><small>{phoneMatch.name} — details filled automatically</small></span></>}
                        {phoneLookupStatus === "found" && phoneMatch?.crossBranch && <><CheckCircle2 size={16} /><span><strong>Existing customer found</strong><small>Enter any missing details. The order will be linked without creating a duplicate.</small></span></>}
                        {phoneLookupStatus === "new" && <><User size={16} /><span><strong>New customer</strong><small>The customer will be registered when this order is created.</small></span></>}
                        {phoneLookupStatus === "error" && <><TriangleAlert size={16} /><span><strong>Customer check was unsuccessful</strong><small>Review the number and try entering it again.</small></span></>}
                      </div>
                    </div>
                    <div className="form-group">
                      <label htmlFor="order-customer-name">Customer Name *</label>
                      <input id="order-customer-name" autoComplete="off"
                        className={`form-control ${phoneMatch?.id ? "is-readonly" : ""}`}
                        placeholder="Juan Dela Cruz"
                        value={form.customer_name}
                        onChange={(e) =>
                          setForm((f) => ({
                            ...f,
                            customer_name: e.target.value,
                          }))
                        }
                        required
                        disabled={!!(phoneMatch && phoneMatch.id)}
                      />
                      {phoneMatch?.id && <span className="form-hint is-readonly-hint">Read-only · This order uses the existing customer record.</span>}
                    </div>
                    {isAdmin && (
                      <div className="form-group">
                        <label htmlFor="order-branch">Branch *</label>
                        <select id="order-branch"
                          className="form-control"
                          value={form.branch}
                          onChange={(e) =>
                            setForm((f) => ({ ...f, branch: e.target.value, addons: {} }))
                          }
                          required
                        >
                          <option value="">Select branch</option>
                          {branchNames.map((branch) => (
                            <option key={branch} value={branch}>
                              {branch}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>
                  {/* An email is optional. A saved email stays read-only so the
                      order confirmation is sent to the verified address. */}
                  {!editing && form.customer_phone.length >= 11 && (
                    <div className="form-group">
                      <label htmlFor="order-customer-email">Customer Email (optional)</label>
                      <input id="order-customer-email" autoComplete="off" spellCheck={false}
                        className={`form-control ${phoneMatch?.email ? "is-readonly" : ""}`}
                        type="email"
                        placeholder="email@example.com"
                        value={form.customer_email}
                        onChange={(e) =>
                          setForm((f) => ({
                            ...f,
                            customer_email: e.target.value,
                          }))
                        }
                        disabled={Boolean(phoneMatch?.email)}
                      />
                      {phoneMatch?.email && <span className="form-hint is-readonly-hint">Read-only · The saved customer email is used for notifications.</span>}
                      <span
                        style={{
                          fontSize: 11,
                          color: "var(--text-muted)",
                          marginTop: 2,
                          display: "block",
                        }}
                      >
                        <Mail
                          size={11}
                          style={{
                            display: "inline",
                            verticalAlign: "middle",
                            marginRight: 4,
                          }}
                        />
                        Email notifications are sent only when an email is provided.
                      </span>
                    </div>
                  )}
                </div>

                <div className="order-section">
                    <div className="order-section-title">
                      <span className="order-step-number">Step 2</span>
                      <span>Select services <small>Add the weight for each service</small></span>
                    </div>
                    {form.items.map((item, index) => {
                      const service = serviceTypes.find((candidate) => String(candidate.id) === String(item.service_type_id));
                      const inputLabel = pricingInputLabel(service);
                      const subtotal = serviceItemSubtotal(item, service, settings);
                      return <div key={index} className="pricing-card" style={{ marginBottom: 10 }}>
                        <div className="form-row">
                          <div className="form-group" style={{ flex: 2 }}>
                            <label htmlFor={`order-item-${index}-service`}>Service {index + 1} *</label>
                            <select id={`order-item-${index}-service`} className={`form-control ${editing && !['received'].includes(editing.status) ? 'is-readonly' : ''}`} value={item.service_type_id} disabled={Boolean(editing && !['received'].includes(editing.status))} onChange={(event) => updateServiceItem(index, { service_type_id: event.target.value, weight_kg: '', quantity: '1', supplies: {} })} required>
                              <option value="">Select service</option>
                              {serviceTypes.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}
                            </select>
                          </div>
                          {inputLabel && <div className="form-group">
                            <label htmlFor={`order-item-${index}-amount`}>{inputLabel} *</label>
                            <input id={`order-item-${index}-amount`} autoComplete="off" className={`form-control ${editing && !['received'].includes(editing.status) ? 'is-readonly' : ''}`} type="number" step="0.1" min="0.1" value={item.weight_kg} disabled={Boolean(editing && !['received'].includes(editing.status))} onChange={(event) => updateServiceItem(index, { weight_kg: event.target.value })} required />
                          </div>}
                          {form.items.length > 1 && <div className="form-group" style={{ alignSelf: 'end' }}>
                            <button type="button" className="btn btn-secondary btn-sm" onClick={() => removeServiceItem(index)} disabled={Boolean(editing && !['received'].includes(editing.status))}>Remove</button>
                          </div>}
                        </div>
                        {service && <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>{service.processing_type === 'air_dry_only' ? 'Air-dry only' : 'Full service'} · Subtotal: ₱{subtotal.toLocaleString(undefined, { maximumFractionDigits: 2 })}</div>}
                      </div>;
                    })}
                    {!editing || editing.status === 'received' ? <button type="button" className="btn btn-secondary btn-sm" onClick={addServiceItem}><Plus size={15} /> Add another service</button> : <InfoNote compact title="Service details are locked">Service details are locked after processing starts so inventory remains accurate.</InfoNote>}
                </div>

                {/* Section: Supplies for this customer (new orders only) */}
                {!editing && (
                  <div className="order-section">
                    <div className="order-section-title">
                      <span className="order-step-number">Step 3</span>
                      <span>Supplies for this customer <small>Change a supply only when the customer asks for something different</small></span>
                      <span className="order-section-optional">Optional</span>
                    </div>
                    <OrderSupplyChoices
                      services={supplyServices}
                      hasSelectedServices={selectedServiceIds.size > 0}
                      onChange={(index, supplies) => updateServiceItem(index, { supplies })}
                    />
                  </div>
                )}

                {/* Section: Add-ons */}
                <div className="order-section">
                  <div className="order-section-title">
                    <span className="order-step-number">Step {3 + supplyStepOffset}</span>
                    <span>Choose add-ons <small>Optional items for the selected services</small></span>
                    <span className="order-section-optional">Optional</span>
                  </div>
                  {addonGroups.length > 0 ? (
                    <div className="addon-service-groups">
                      {addonGroups.map((group) => (
                        <section
                          key={group.serviceId}
                          className="addon-service-group"
                          aria-labelledby={`addon-service-${group.serviceId}`}
                        >
                          <div className="addon-service-heading">
                            <span className="addon-service-kicker">Connected service</span>
                            <strong id={`addon-service-${group.serviceId}`}>{group.serviceName}</strong>
                            <span className="addon-service-help">These add-ons apply only to this service.</span>
                          </div>
                          <div className="addon-grid">
                            {group.addons.map((item) => {
                              const qty = form.addons[item.id] || 0;
                              const noStock = item.current_stock < 1 && qty === 0;
                              return (
                                <div
                                  key={item.id}
                                  className={`addon-item ${qty > 0 ? "selected" : ""} ${noStock ? "out-of-stock" : ""}`}
                                >
                                  <div className="addon-info">
                                    <span className="addon-name-row">
                                      <span className="addon-name">{item.name}</span>
                                      <span className="addon-service-badge">For {group.serviceName}</span>
                                    </span>
                                    <span className="addon-stock">
                                      ₱{Number(item.unit_price || 0).toLocaleString()} / {unitName(item.unit)}
                                      {" · "}{quantity(item.current_stock, item.unit)} in stock
                                    </span>
                                  </div>
                                  <div className="addon-qty">
                                    {qty > 0 && (
                                      <button
                                        type="button"
                                        className="addon-btn"
                                        aria-label={`Remove one ${item.name} from ${group.serviceName}`}
                                        onClick={() => updateAddon(item.id, -1)}
                                      >
                                        <Minus size={14} />
                                      </button>
                                    )}
                                    {qty > 0 && (
                                      <span className="addon-count">{qty}</span>
                                    )}
                                    <button
                                      type="button"
                                      className="addon-btn addon-btn-add"
                                      aria-label={`Add one ${item.name} to ${group.serviceName}`}
                                      onClick={() => updateAddon(item.id, 1)}
                                      disabled={noStock || qty >= item.current_stock}
                                    >
                                      <Plus size={14} />
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </section>
                      ))}
                    </div>
                  ) : (
                    <div className="addon-empty-state">
                      {selectedServiceIds.size > 0
                        ? "No add-ons are connected to the selected services."
                        : "Select a service in Step 2 to see its available add-ons."}
                    </div>
                  )}
                  {Object.keys(form.addons).length > 0 && (
                    <div className="soap-selected-info">
                      <CheckCircle2 size={15} />
                      <span>
                        {Object.entries(form.addons)
                          .filter(([, qty]) => qty > 0)
                          .map(([id, qty]) => {
                            const item = branchInventoryItems.find(
                              (i) => String(i.id) === String(id),
                            );
                            const serviceName = serviceTypes.find(
                              (service) => String(service.id) === String(item?.service_type_id),
                            )?.name || "Selected service";
                            return `${serviceName}: ${item?.name || "Item"} ×${qty}`;
                          })
                          .join(", ")}{" "}
                        — will be deducted from inventory
                      </span>
                    </div>
                  )}
                </div>

                {/* Price Breakdown */}
                <div className="order-section">
                  <div className="order-section-title">
                    <span className="order-step-number">Step {4 + supplyStepOffset}</span>
                    <span>Review the total <small>Confirm services, weights, add-ons, and rewards</small></span>
                  </div>
                  {!editing && loyaltyPreview && (
                    <div className="account-security-notice" style={{ marginBottom: 14 }}>
                      <CheckCircle2 size={16} />
                      <span><strong>Loyalty reward applied automatically:</strong> {loyaltyPreview.reward_type === "percentage_discount" ? `${loyaltyPreview.discount_percent}% off this entire order, including add-ons and excess kg.` : `one free ${freeLoadLabel()}; add-ons and excess kg remain payable.`}</span>
                    </div>
                  )}
                  <div className="pricing-card">
                      <div className="pricing-header">Price Breakdown</div>
                    {form.items.map((serviceItem, index) => {
                      const service = serviceTypes.find((candidate) => String(candidate.id) === String(serviceItem.service_type_id));
                      const unit = ` · ${serviceItem.weight_kg || 0} kg`;
                      return <div key={`summary-${index}`} className="pricing-row"><span>{service?.name || 'Service'}{unit}</span><span>₱{serviceItemSubtotal(serviceItem, service, settings).toLocaleString(undefined, { maximumFractionDigits: 2 })}</span></div>;
                    })}
                    <div className="pricing-row" style={{ display: "none" }}>
                      <span>
                        Laundry (
                        {form.weight_kg
                          ? parseFloat(form.weight_kg) <= BUNDLE_KG
                            ? `₱${BUNDLE_PRICE} minimum (${BUNDLE_KG}kg below)`
                            : `₱${BUNDLE_PRICE} + ₱${EXCESS_KG_PRICE}/kg excess`
                          : `₱${BUNDLE_PRICE} minimum for ${BUNDLE_KG}kg`}
                        )
                      </span>
                      <span>
                        ₱
                        {form.weight_kg
                          ? (() => {
                              const weight = parseFloat(form.weight_kg) || 0;

                              if (weight <= BUNDLE_KG) {
                                return BUNDLE_PRICE;
                              }

                              return (
                                BUNDLE_PRICE +
                                Math.ceil(weight - BUNDLE_KG) * EXCESS_KG_PRICE
                              );
                            })().toLocaleString()
                          : "0"}
                      </span>
                    </div>
                    {Object.entries(form.addons)
                      .filter(([, qty]) => qty > 0)
                      .map(([id, qty]) => {
                        const item = branchInventoryItems.find((i) => i.id === id);
                        const serviceName = serviceTypes.find(
                          (service) => String(service.id) === String(item?.service_type_id),
                        )?.name || "Selected service";
                        return (
                          <div key={id} className="pricing-row">
                            <span>
                              {item?.name || "Add-on"} <small className="pricing-addon-service">for {serviceName}</small> ×{qty}
                            </span>
                            <span>₱{(qty * Number(item?.unit_price || 0)).toLocaleString()}</span>
                          </div>
                        );
                      })}
                    {!editing && supplyServices.map((service) => {
                      const charge = supplyCharge(service.choices, service.recipe, service.loads);
                      return charge > 0 ? (
                        <div key={`supply-charge-${service.index}`} className="pricing-row">
                          <span>Supply changes <small className="pricing-addon-service">for {service.label}</small></span>
                          <span>{peso(charge)}</span>
                        </div>
                      ) : null;
                    })}
                    {(() => {
                      const rawTotal = calcPrice(form.items, form.addons);
                      const reward = loyaltyPreview;
                      const total = loyaltyPrice(rawTotal, reward);
                      return <>
                        {reward && <div className="pricing-row loyalty-discount-row" style={{ fontWeight: 700 }}>
                          <span>{reward.reward_type === "percentage_discount" ? `${reward.discount_percent}% loyalty discount` : `Free ${freeLoadLabel()}`}</span>
                          <span>−₱{(rawTotal - total).toLocaleString(undefined, { maximumFractionDigits: 2 })}</span>
                        </div>}
                    <div className="pricing-total">
                      <span>{reward ? "Total after reward" : "Total"}</span>
                      <span>
                        ₱
                        {total.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                      </span>
                    </div>
                      </>;
                    })()}
                  </div>
                </div>

                {/* Section: Payment */}
                <div className="order-section">
                  <div className="order-section-title">
                    <span className="order-step-number">Step {5 + supplyStepOffset}</span>
                    <span>Record payment <small>Enter an amount now, or leave it blank when payment will follow</small></span>
                    <span className="order-section-optional">
                      Payment optional
                    </span>
                  </div>
                  {editing && <div style={{ margin: "0 0 12px" }}>
                    <p className="form-hint" style={{ margin: "0 0 8px" }}>To add money, use Record additional payment. Saved payments are not changed here.</p>
                    {Number(editing.total_price || 0) > Number(editing.amount_paid || 0) && (
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => {
                        setShowModal(false);
                        setEditing(null);
                        openAdditionalPayment(editing);
                      }}>
                        <Plus size={15} /> Record additional payment
                      </button>
                    )}
                  </div>}
                  <div className="form-row">
                    <div className="form-group">
                      <label htmlFor="order-payment-method">Method</label>
                      <select id="order-payment-method"
                        className="form-control is-readonly"
                        value={form.payment_method}
                        disabled
                      >
                        <option value="cash">Cash</option>
                      </select>
                      <span className="form-hint is-readonly-hint">Cash only</span>
                    </div>
                    <div className="form-group">
                      <label htmlFor="order-amount-paid">Amount Paid Now (₱)</label>
                      <input id="order-amount-paid" autoComplete="off"
                        className={`form-control ${editing ? "is-readonly" : ""}`}
                        type="number"
                        step="0.01"
                        min="0"
                        max={loyaltyPrice(calcPrice(form.items, form.addons), loyaltyPreview)}
                        placeholder="0.00"
                        value={form.amount_paid}
                        disabled={Boolean(editing)}
                        onChange={(e) =>
                          setForm((f) => ({
                            ...f,
                            amount_paid: e.target.value,
                          }))
                        }
                      />
                      {!editing && <span className="form-hint">Blank or 0 = unpaid. Collect the balance before release.</span>}
                      {editing && <span className="form-hint is-readonly-hint">Read-only · Existing payments are preserved in the audit ledger.</span>}
                      {(() => {
                        const rawTotal = calcPrice(form.items, form.addons);
                        const reward = loyaltyPreview;
                        const total = loyaltyPrice(rawTotal, reward);
                        const paid = parseFloat(form.amount_paid) || 0;
                        const status =
                          paid <= 0
                            ? "unpaid"
                            : paid >= total
                              ? "paid"
                              : "partial";
                        if (!form.items?.length || total <= 0) return null;
                        return (
                          <div
                            style={{
                              marginTop: 6,
                              fontSize: 12,
                              display: "flex",
                              alignItems: "center",
                              gap: 8,
                            }}
                          >
                            <span className={`badge badge-${status}`}>
                              {status}
                            </span>
                            {paid < total && (
                              <span className="payment-balance-copy">
                                Balance: ₱{(total - paid).toLocaleString()}
                              </span>
                            )}
                            {paid >= total && (
                              <span className="payment-paid-copy">
                                Fully paid
                              </span>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  </div>
                </div>

              </div>
              <div className="order-modal-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={savingOrder}
                  onClick={() => setShowModal(false)}
                >
                  Cancel
                </button>
                <LoadingButton type="submit" className="btn btn-primary" disabled={phoneLookupStatus === "checking"} loading={savingOrder} loadingLabel={editing ? "Updating…" : "Creating…"}>
                  {editing ? "Update Order" : "Create Order"}
                </LoadingButton>
              </div>
            </form>
          </div>
        </div>
      )}
      {showAdditionalPaymentModal && (
        <div className="modal-overlay" onClick={() => !recordingPayment && setShowAdditionalPaymentModal(false)}>
          <div className="order-modal" role="dialog" aria-modal="true" aria-labelledby="additional-payment-title" onClick={(event) => event.stopPropagation()}>
            <div className="order-modal-header">
              <div>
                <h3 id="additional-payment-title">Record Additional Payment</h3>
                <p style={{ margin: "4px 0 0", color: "var(--text-muted)", fontSize: 13 }}>Order #{selectedOrder?.order_number}</p>
              </div>
              <button className="btn-icon" disabled={recordingPayment} onClick={() => setShowAdditionalPaymentModal(false)} aria-label="Close payment dialog">
                <X size={20} />
              </button>
            </div>
            <div className="order-modal-body">
              <StepHint steps={["Check the balance", "Enter the cash received", "Record"]} />
              <div className="form-group">
                <label>Remaining Balance</label>
                <div className="form-control is-readonly" aria-readonly="true" style={{ display: "flex", alignItems: "center", fontWeight: 700 }}>
                  ₱{Math.max(0, Number(selectedOrder?.total_price || 0) - Number(selectedOrder?.amount_paid || 0)).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </div>
              </div>
              <div className="form-row">
                <div className="form-group">
                  <label htmlFor="additional-payment-method">Method</label>
                  <select id="additional-payment-method" className="form-control is-readonly" value={additionalPayment.paymentMethod} disabled>
                    <option value="cash">Cash</option>
                  </select>
                  <span className="form-hint is-readonly-hint">Cash only</span>
                </div>
                <div className="form-group">
                  <label htmlFor="additional-payment-amount">Amount to Add (₱)</label>
                  <input id="additional-payment-amount" autoComplete="off" className="form-control" type="number" min="0.01" step="0.01" inputMode="decimal" autoFocus value={additionalPayment.amount} disabled={recordingPayment} onChange={(event) => setAdditionalPayment((current) => ({ ...current, amount: event.target.value }))} placeholder="0.00" />
                </div>
              </div>
              <InfoToggle label="About this payment">This adds a new payment entry. Earlier payments stay as they are, and the entry is kept in the payment history.</InfoToggle>
            </div>
            <div className="order-modal-footer">
              <button className="btn btn-secondary" disabled={recordingPayment} onClick={() => setShowAdditionalPaymentModal(false)}>Cancel</button>
              <LoadingButton className="btn btn-primary" loading={recordingPayment} loadingLabel="Recording…" onClick={recordAdditionalPayment}>Record Payment</LoadingButton>
            </div>
          </div>
        </div>
      )}
      {paymentCorrection && (
        <div className="modal-overlay" onClick={() => !savingCorrection && setPaymentCorrection(null)}>
          <div className="order-modal" role="dialog" aria-modal="true" aria-labelledby="payment-correction-title" onClick={(event) => event.stopPropagation()}>
            <div className="order-modal-header">
              <div>
                <h3 id="payment-correction-title">Correct Payment</h3>
                <p style={{ margin: "4px 0 0", color: "var(--text-muted)", fontSize: 13 }}>
                  Order #{paymentCorrection.order.order_number} · Total {peso(paymentCorrection.order.total_price)} · Paid {peso(paymentCorrection.order.amount_paid)}
                </p>
              </div>
              <button className="btn-icon" disabled={savingCorrection} onClick={() => setPaymentCorrection(null)} aria-label="Close payment correction">
                <X size={20} />
              </button>
            </div>
            <div className="order-modal-body">
              {!paymentCorrection.entries ? <InlineSkeleton /> : (
                <>
                  <StepHint steps={["Pick the payment", "Enter the right amount", "Give a reason", "Save"]} />
                  <div className="form-group">
                    <label htmlFor="payment-correction-entry">Payment to correct *</label>
                    <select id="payment-correction-entry" className="form-control" value={paymentCorrection.paymentId} disabled={savingCorrection}
                      onChange={(event) => setPaymentCorrection((current) => ({ ...current, paymentId: event.target.value }))}>
                      <option value="">Choose a payment</option>
                      {paymentCorrection.entries.map((entry) => (
                        <option key={entry.id} value={entry.id}>
                          {peso(entry.amount)} · {entry.paid_at ? format(new Date(entry.paid_at), "MMM d, yyyy h:mm a") : "No date"}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="form-group">
                    <label htmlFor="payment-correction-amount">Correct amount (₱) *</label>
                    <input id="payment-correction-amount" autoComplete="off" className="form-control" type="number" min="0" step="0.01" inputMode="decimal"
                      value={paymentCorrection.correctAmount} disabled={savingCorrection} placeholder="0.00"
                      onChange={(event) => setPaymentCorrection((current) => ({ ...current, correctAmount: event.target.value }))} />
                    <span className="form-hint">Recorded by mistake? Enter 0.</span>
                  </div>
                  <div className="form-group">
                    <label htmlFor="payment-correction-reason">Reason *</label>
                    <textarea id="payment-correction-reason" className="form-control" rows={3} maxLength={500} disabled={savingCorrection}
                      value={paymentCorrection.reason} placeholder="For example: cash counted at closing was ₱20 short of the recorded amount"
                      onChange={(event) => setPaymentCorrection((current) => ({ ...current, reason: event.target.value }))} />
                  </div>
                  {!isAdmin && (
                    <p className="form-hint" style={{ margin: "0 0 12px" }}>
                      Only your own payments, within {staffPaymentWindowMinutes()} minute{staffPaymentWindowMinutes() === 1 ? "" : "s"}. After that, ask an administrator.
                    </p>
                  )}
                  <InfoToggle label="What happens to the old payment">
                    The recorded payment stays on record as corrected, and the correct amount is saved on the same payment date. The order's amount paid, the dashboards and analytics use the correct amount, and the correction and reason are recorded in the Audit Log.
                  </InfoToggle>
                </>
              )}
            </div>
            <div className="order-modal-footer">
              <button className="btn btn-secondary" disabled={savingCorrection} onClick={() => setPaymentCorrection(null)}>Cancel</button>
              <LoadingButton className="btn btn-primary" loading={savingCorrection} loadingLabel="Saving…" disabled={!paymentCorrection.entries} onClick={savePaymentCorrection}>Save Correction</LoadingButton>
            </div>
          </div>
        </div>
      )}
      <ConfirmDialog
        open={Boolean(releaseConfirmationOrder)}
        title="Confirm garment release"
        message={releaseConfirmationOrder ? (
          <div className="release-confirmation-message">
            <p>Release order <strong>#{releaseConfirmationOrder.order_number}</strong> to the customer?</p>
            <div className="release-confirmation-summary">
              <span>Payment</span>
              <strong>Fully paid · ₱{Number(releaseConfirmationOrder.total_price || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
            </div>
            <small>Confirm after handing over the laundry. A released order cannot be cancelled.</small>
          </div>
        ) : null}
        confirmLabel="Confirm Release"
        cancelLabel="Keep as Ready"
        variant="primary"
        loading={updatingOrderId === releaseConfirmationOrder?.id}
        onClose={() => setReleaseConfirmationOrder(null)}
        onConfirm={confirmFullyPaidRelease}
      />
      {supplyEdit && supplyEditService && (
        <div className="modal-overlay" onClick={() => !savingSupplyEdit && setSupplyEdit(null)}>
          <div className="modal order-modal" role="dialog" aria-modal="true" aria-labelledby="supply-edit-title" style={{ maxWidth: 640 }} onClick={(event) => event.stopPropagation()}>
            <div className="modal-header">
              <div>
                <h3 id="supply-edit-title">Change supplies</h3>
                <p>{supplyEditService.label} on order {supplyEdit.order.order_number}. Stock and the price are recalculated when you save.</p>
              </div>
              <button className="btn-icon" type="button" aria-label="Close" disabled={savingSupplyEdit} onClick={() => setSupplyEdit(null)}><X size={20} /></button>
            </div>
            <div className="modal-body">
              <OrderSupplyChoices
                services={[supplyEditService]}
                hasSelectedServices
                onChange={(_index, choices) => setSupplyEdit((current) => current && ({ ...current, choices }))}
              />
              <InfoNote compact title="Price">
                Approved replacements may add a charge. If the customer has already paid more than the new total, keep the paid change or cancel the order and create it again.
              </InfoNote>
            </div>
            <div className="modal-footer">
              <button className="btn btn-secondary" type="button" disabled={savingSupplyEdit} onClick={() => setSupplyEdit(null)}>Cancel</button>
              <LoadingButton className="btn btn-primary" type="button" loading={savingSupplyEdit} loadingLabel="Saving…" onClick={saveSupplyEdit}>Save supplies</LoadingButton>
            </div>
          </div>
        </div>
      )}
      {showPaymentModal && (
        <div
          className="modal-overlay"
          onClick={() => updatingOrderId !== selectedOrder?.id && setShowPaymentModal(false)}
        >
          <div className="order-modal" role="dialog" aria-modal="true" aria-labelledby="complete-payment-title" onClick={(e) => e.stopPropagation()}>
            <div className="order-modal-header">
              <h3 id="complete-payment-title">Complete Payment</h3>
              <button
                className="btn-icon"
                aria-label="Close payment"
                disabled={updatingOrderId === selectedOrder?.id}
                onClick={() => setShowPaymentModal(false)}
              >
                <X size={20} />
              </button>
            </div>

            <div className="order-modal-body">
              <StepHint steps={["Collect this amount", "Hand over the laundry", "Confirm & Release"]} />
              <div className="form-group">
                <label>Remaining Amount</label>
                <div className="form-control is-readonly" aria-readonly="true" style={{ display: "flex", alignItems: "center", fontWeight: 700 }}>
                  ₱{Math.max(0, Number(selectedOrder?.total_price || 0) - Number(selectedOrder?.amount_paid || 0)).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </div>
              </div>
              <InfoToggle label="What Confirm & Release does">It records this exact balance as a cash payment and marks the order Released. Earlier payments are not changed, and a released order cannot be cancelled.</InfoToggle>
            </div>

            <div className="order-modal-footer">
              <button
                className="btn btn-secondary"
                disabled={updatingOrderId === selectedOrder?.id}
                onClick={() => setShowPaymentModal(false)}
              >
                Cancel
              </button>
              <LoadingButton
                className="btn btn-primary"
                loading={updatingOrderId === selectedOrder?.id}
                loadingLabel="Releasing…"
                onClick={completePaymentAndRelease}
              >
                Confirm & Release
              </LoadingButton>
            </div>
          </div>
        </div>
      )}
      {cancellingOrder && (
        <div
          className="modal-overlay"
          role="presentation"
          onMouseDown={() => !isCancelling && setCancellingOrder(null)}
        >
          <div
            className="order-modal cancellation-alert"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="cancel-order-title"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="order-modal-header">
              <div className="cancellation-alert-title">
                <span className="cancellation-alert-icon"><TriangleAlert size={22} /></span>
                <div><h3 id="cancel-order-title">Cancel this order?</h3><p>Order #{cancellingOrder.order_number}</p></div>
              </div>
              <button className="btn-icon" aria-label="Close cancellation dialog" disabled={isCancelling} onClick={() => setCancellingOrder(null)}><X size={20} /></button>
            </div>
            <div className="order-modal-body">
              <div className="cancellation-alert-message">
                <strong>This action changes the order status to Cancelled.</strong>
                <span>{cancelStockText(cancellingOrder)}{" "}
                  {Number(cancellingOrder.amount_paid) > 0
                    ? <>The <b>₱{Number(cancellingOrder.amount_paid).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</b> paid for this order will be recorded as refunded under your name. Return this cash to the customer.</>
                    : "No payment was collected, so no refund is needed."}</span>
              </div>
              <div className="form-group">
                <label htmlFor="cancellation-reason">Cancellation reason *</label>
                <textarea id="cancellation-reason" autoComplete="off" autoFocus className="form-control" rows={4} disabled={isCancelling} value={cancellationReason} onChange={(event) => setCancellationReason(event.target.value)} placeholder="Explain why this order is being cancelled" />
              </div>
            </div>
            <div className="order-modal-footer">
              <button className="btn btn-secondary" disabled={isCancelling} onClick={() => setCancellingOrder(null)}>Keep Order</button>
              <button className="btn btn-danger cancellation-confirm-btn" disabled={isCancelling || !cancellationReason.trim()} onClick={confirmCancellation}>
                {isCancelling ? <><Loader2 size={16} className="spin" /> Cancelling…</> : cancelStockReturn(cancellingOrder) === "all" ? "Cancel Order & Restore Stock" : "Cancel Order"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
