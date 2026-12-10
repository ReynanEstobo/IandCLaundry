import { database } from '../config/supabase.js'
import { assertEmail, assertPhilippineMobile, assertText } from '../utils/validation.js'
import { assertUniqueInventoryName, assertWholeForUnit } from '../utils/recordRules.js'
import { sendReadyCorrectionEmail } from './notificationController.js'

function requireBranch(identity) {
  if (!identity.staffId) throw Object.assign(new Error('Your account must have a staff profile before it can process operations.'), { status: 403 })
  if (identity.role !== 'admin' && (!identity.branchId || !identity.branch)) throw Object.assign(new Error('Your staff account must be assigned to a branch.'), { status: 403 })
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SUPPLY_CHOICES = new Set(['default', 'substitute', 'customer_own', 'none'])

// A service may carry the customer's supply choices: an approved replacement,
// the customer's own supplies, or none. Only the choice is passed on: the
// database takes each replacement's amount and extra charge from the
// Administrator's settings, so an amount or price sent here is dropped.
function supplyChoices(supplies) {
  if (supplies === undefined || supplies === null) return undefined
  if (!Array.isArray(supplies) || supplies.length > 20) {
    throw Object.assign(new Error('Supply choices must be sent as a short list.'), { status: 400 })
  }
  return supplies.map(supply => {
    if (!supply || typeof supply !== 'object' || !UUID_PATTERN.test(String(supply.requirement_id || ''))) {
      throw Object.assign(new Error('Each supply choice must name the usual supply it changes.'), { status: 400 })
    }
    if (!SUPPLY_CHOICES.has(supply.choice)) throw Object.assign(new Error('Choose a valid supply option.'), { status: 400 })
    if (supply.choice !== 'substitute') return { requirement_id: supply.requirement_id, choice: supply.choice }
    // Current forms send the approved replacement; older ones sent the item.
    if (UUID_PATTERN.test(String(supply.replacement_id || ''))) {
      return { requirement_id: supply.requirement_id, choice: 'substitute', replacement_id: supply.replacement_id }
    }
    if (UUID_PATTERN.test(String(supply.item_id || ''))) {
      return { requirement_id: supply.requirement_id, choice: 'substitute', item_id: supply.item_id }
    }
    throw Object.assign(new Error('Choose the item to use instead.'), { status: 400 })
  })
}

async function resolveBranch(identity, requestedBranch) {
  requireBranch(identity)
  if (identity.role !== 'admin') return { id: identity.branchId, name: identity.branch }
  if (!requestedBranch) throw Object.assign(new Error('Administrators must select a branch.'), { status: 400 })
  const { data, error } = await database.from('branches').select('id, name').eq('name', requestedBranch).maybeSingle()
  if (error || !data) throw Object.assign(new Error('The selected branch does not exist.'), { status: 400 })
  return data
}

export async function createOrder(body, identity) {
  const { customer = {}, order = {}, addons = {}, branch, loyaltyRewardId = null } = body || {}
  const selectedBranch = await resolveBranch(identity, branch)
  const serviceItems = Array.isArray(order.items) ? order.items : (Array.isArray(body?.items) ? body.items : [])
  const weight = Number(order.weight_kg)
  const previewTotal = Number(order.total_price)
  const rawAmountPaid = order.amount_paid
  const amountPaid = rawAmountPaid === undefined || rawAmountPaid === null || String(rawAmountPaid).trim() === ''
    ? 0
    : Number(rawAmountPaid)
  const paymentMethod = String(order.payment_method || 'cash').trim().toLowerCase()
  if (paymentMethod !== 'cash') {
    throw Object.assign(new Error('Cash is the only accepted payment method.'), { status: 400 })
  }
  if (!serviceItems.length && (!Number.isFinite(weight) || weight <= 0)) {
    throw Object.assign(new Error('Add at least one service item or a valid order weight.'), { status: 400 })
  }
  const items = serviceItems.map(item => {
    if (!item?.service_type_id) throw Object.assign(new Error('Choose a service for every service item.'), { status: 400 })
    if (item.weight_kg !== undefined && item.weight_kg !== '' && (!Number.isFinite(Number(item.weight_kg)) || Number(item.weight_kg) <= 0)) {
      throw Object.assign(new Error('Service weights must be greater than zero.'), { status: 400 })
    }
    if (item.quantity !== undefined && item.quantity !== '' && (!Number.isFinite(Number(item.quantity)) || Number(item.quantity) <= 0)) {
      throw Object.assign(new Error('Service quantities must be greater than zero.'), { status: 400 })
    }
    const supplies = supplyChoices(item.supplies)
    const { supplies: _sent, ...service } = item
    return supplies ? { ...service, supplies } : service
  })
  for (const quantity of Object.values(addons || {})) {
    const parsed = Number(quantity)
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw Object.assign(new Error('Add-on quantities must be whole numbers greater than zero.'), { status: 400 })
    }
  }
  if ((rawAmountPaid !== undefined && rawAmountPaid !== null && !['number', 'string'].includes(typeof rawAmountPaid)) || !Number.isFinite(amountPaid) || amountPaid < 0) {
    throw Object.assign(new Error('A valid non-negative payment amount is required.'), { status: 400 })
  }
  if (Number.isFinite(previewTotal) && previewTotal >= 0 && amountPaid > previewTotal) {
    throw Object.assign(new Error('Payment cannot be greater than the full order total.'), { status: 400 })
  }
  const validatedCustomer = { ...customer }
  validatedCustomer.name = assertText(customer.name, { label: 'Customer name', min: 2, max: 120 })
  validatedCustomer.phone = assertPhilippineMobile(customer.phone)
  validatedCustomer.email = assertEmail(customer.email, { label: 'Customer email' })
  const payload = {
    // The database resolves price snapshots. Client totals are previews only.
    items,
    service_type_id: order.service_type_id || serviceItems[0]?.service_type_id || null,
    weight_kg: Number.isFinite(weight) ? weight : null,
    payment_method: 'cash',
    payment_status: amountPaid <= 0 ? 'unpaid' : (Number.isFinite(previewTotal) && amountPaid >= previewTotal ? 'paid' : 'partial'),
    amount_paid: amountPaid,
    client_request_id: order.client_request_id || body?.clientRequestId || globalThis.crypto.randomUUID(),
  }
  const { data, error } = await database.rpc('create_branch_order', {
    p_branch_id: selectedBranch.id,
    p_staff_id: identity.staffId,
    p_customer: validatedCustomer,
    p_order: payload,
    p_addons: addons,
    // Retained for legacy RPC callers; multi-service SQL no longer relies on
    // this aggregate to deduct stock.
    p_loads: Number.isFinite(weight) && weight > 0 ? Math.max(1, Math.ceil(weight / Number(body.bundleKg || 8))) : 0,
    p_loyalty_reward_id: loyaltyRewardId || null,
  })
  if (error) throw Object.assign(new Error(error.message), { status: 400, details: error })
  return { data }
}

async function assertOrderAccess(orderId, identity) {
  requireBranch(identity)
  const { data: order, error } = await database.from('orders').select('id, branch_id, status').eq('id', orderId).maybeSingle()
  if (error || !order) throw Object.assign(new Error('Order not found.'), { status: 404 })
  if (identity.role !== 'admin' && order.branch_id !== identity.branchId) {
    throw Object.assign(new Error('You can only update orders assigned to your branch.'), { status: 403 })
  }
  return order
}

// Changes the supplies of one service while the order is still "Received".
// The database returns the old supplies to stock, takes the new ones, and
// recalculates the charge and the total.
export async function updateOrderItemSupplies(body, identity) {
  const itemId = String(body?.orderItemId || '').trim()
  if (!UUID_PATTERN.test(itemId)) throw Object.assign(new Error('A service on the order is required.'), { status: 400 })
  const supplies = supplyChoices(Array.isArray(body?.supplies) ? body.supplies : []) || []
  requireBranch(identity)
  const { data: item, error: itemError } = await database.from('order_items').select('id, order_id, branch_id').eq('id', itemId).maybeSingle()
  if (itemError || !item) throw Object.assign(new Error('Service not found.'), { status: 404 })
  if (identity.role !== 'admin' && item.branch_id !== identity.branchId) {
    throw Object.assign(new Error('You can only change orders assigned to your branch.'), { status: 403 })
  }
  const { data, error } = await database.rpc('update_order_item_supplies', {
    p_order_item_id: item.id, p_staff_id: identity.staffId, p_supplies: supplies,
  })
  if (error) throw Object.assign(new Error(error.message), { status: 400, details: error })
  return { data }
}

export async function transitionOrderItem(body, identity) {
  const itemId = String(body?.orderItemId || '').trim()
  const status = String(body?.status || '').trim()
  if (!itemId || !['on_process', 'completed'].includes(status)) {
    throw Object.assign(new Error('A service item and a valid next stage are required.'), { status: 400 })
  }
  requireBranch(identity)
  const { data, error } = await database.rpc('transition_order_item', {
    p_order_item_id: itemId, p_staff_id: identity.staffId, p_new_status: status,
  })
  if (error) throw Object.assign(new Error(error.message), { status: 400, details: error })
  return { data }
}

// Keeps the existing order-board controls useful: start begins all received
// items and ready completes all in-process items, transactionally.
export async function transitionAllOrderItems(body, identity) {
  const orderId = String(body?.orderId || '').trim()
  const requestedStatus = String(body?.status || '').trim()
  const itemStatus = requestedStatus === 'on_process' ? 'on_process' : requestedStatus === 'ready' ? 'completed' : null
  if (!orderId || !itemStatus) throw Object.assign(new Error('A valid order stage is required.'), { status: 400 })
  await assertOrderAccess(orderId, identity)
  const { data, error } = await database.rpc('transition_all_order_items', {
    p_order_id: orderId, p_staff_id: identity.staffId, p_new_status: itemStatus,
  })
  if (error) throw Object.assign(new Error(error.message), { status: 400, details: error })
  return { data }
}

export async function restockInventory(body, identity) {
  const { itemId, quantity, costTotal } = body || {}
  const added = Number(quantity)
  if (!itemId || !Number.isFinite(added) || added <= 0) throw Object.assign(new Error('A valid inventory item and restock quantity are required.'), { status: 400 })
  requireBranch(identity)
  const { data: item, error: itemError } = await database.from('inventory_items').select('id, name, current_stock, unit, branch, branch_id').eq('id', itemId).maybeSingle()
  if (itemError || !item) throw Object.assign(new Error('Inventory item not found.'), { status: 404 })
  if (identity.role !== 'admin' && item.branch_id !== identity.branchId) throw Object.assign(new Error('You can only restock inventory assigned to your branch.'), { status: 403 })
  assertWholeForUnit(item.unit, added, 'Quantity to add')
  const { data, error } = await database.rpc('restock_branch_inventory', {
    p_item_id: item.id,
    p_quantity: added,
    p_cost_total: Number(costTotal) || 0,
    p_supplier: '',
    p_staff_id: identity.staffId,
  })
  if (error) throw Object.assign(new Error(error.message), { status: 400, details: error })
  return { data }
}

export async function createInventoryItem(body, identity) {
  const name = String(body?.name || '').trim()
  const unit = String(body?.unit || '').trim()
  const requestedBranch = body?.branch
  const quantity = Number(body?.quantity)
  const minimumStock = Number(body?.minimumStock ?? 0)
  const costTotal = Number(body?.costTotal ?? 0)
  const allowedUnits = new Set(['pcs', 'kg', 'L', 'mL', 'g', 'packs', 'bottles', 'sachets'])
  if (!name || name.length > 120) throw Object.assign(new Error('Enter an inventory item name (up to 120 characters).'), { status: 400 })
  if (!allowedUnits.has(unit)) throw Object.assign(new Error('Choose a valid inventory unit.'), { status: 400 })
  if (!Number.isFinite(quantity) || quantity < 0 || !Number.isFinite(minimumStock) || minimumStock < 0) {
    throw Object.assign(new Error('Stock quantities must be valid non-negative numbers.'), { status: 400 })
  }
  if (!Number.isFinite(costTotal) || costTotal < 0 || (costTotal > 0 && quantity <= 0)) {
    throw Object.assign(new Error('Enter a valid total cost. Initial stock must be greater than zero when a cost is recorded.'), { status: 400 })
  }

  assertWholeForUnit(unit, quantity, 'Current stock')
  assertWholeForUnit(unit, minimumStock, 'Minimum stock level')
  const selectedBranch = await resolveBranch(identity, requestedBranch)
  await assertUniqueInventoryName(database, { name, branchId: selectedBranch.id, branchName: selectedBranch.name })
  const { data, error } = await database.rpc('create_branch_inventory_item', {
    p_branch_id: selectedBranch.id,
    p_staff_id: identity.staffId,
    p_name: name,
    p_unit: unit,
    p_quantity: quantity,
    p_minimum_stock: minimumStock,
    p_cost_total: costTotal,
    p_supplier: '',
  })
  if (error) throw Object.assign(new Error(error.message), { status: 400, details: error })
  return { data }
}

export async function cancelOrder(body, identity) {
  const orderId = body?.orderId
  const reason = String(body?.reason || '').trim()
  if (!orderId || !reason) throw Object.assign(new Error('A cancellation reason is required.'), { status: 400 })
  requireBranch(identity)
  const { data: order, error: orderError } = await database.from('orders').select('id, branch, branch_id, status').eq('id', orderId).maybeSingle()
  if (orderError || !order) throw Object.assign(new Error('Order not found.'), { status: 404 })
  if (identity.role !== 'admin' && order.branch_id !== identity.branchId) throw Object.assign(new Error('You can only cancel orders assigned to your branch.'), { status: 403 })
  const { data, error } = await database.rpc('cancel_branch_order', {
    p_order_id: order.id, p_staff_id: identity.staffId, p_reason: reason,
  })
  if (error) throw Object.assign(new Error(error.message), { status: 400, details: error })
  return { data }
}

export async function transitionOrder(body, identity) {
  const orderId = body?.orderId
  const nextStatus = String(body?.status || '').trim()
  const correctionReason = String(body?.correctionReason || '').trim()
  if (!orderId || !['received', 'on_process', 'ready', 'released'].includes(nextStatus)) {
    throw Object.assign(new Error('A valid order stage is required.'), { status: 400 })
  }
  if (nextStatus === 'released' && body?.releaseConfirmed !== true) {
    throw Object.assign(new Error('Confirm the garment release before continuing.'), { status: 400 })
  }
  requireBranch(identity)
  const { data: order, error: orderError } = await database
    .from('orders')
    .select('id, branch_id, status')
    .eq('id', orderId)
    .maybeSingle()
  if (orderError || !order) throw Object.assign(new Error('Order not found.'), { status: 404 })
  if (identity.role !== 'admin' && order.branch_id !== identity.branchId) {
    throw Object.assign(new Error('You can only update orders assigned to your branch.'), { status: 403 })
  }
  if (!correctionReason && (nextStatus === 'on_process' || nextStatus === 'ready')) {
    const { data, error } = await database.rpc('transition_all_order_items', {
      p_order_id: orderId, p_staff_id: identity.staffId,
      p_new_status: nextStatus === 'ready' ? 'completed' : 'on_process',
    })
    if (error) throw Object.assign(new Error(error.message), { status: 400, details: error })
    return { data }
  }
  const { data, error } = await database.rpc('transition_branch_order', {
    p_order_id: orderId,
    p_staff_id: identity.staffId,
    p_new_status: nextStatus,
    p_correction_reason: correctionReason || null,
  })
  if (error) throw Object.assign(new Error(error.message), { status: 400, details: error })
  // Marked ready by mistake and moved back: if the customer was emailed that
  // it is ready, email them that it is not ready yet. The move itself has
  // already been saved; the result only tells staff what the customer knows.
  if (order.status === 'ready' && nextStatus === 'on_process') {
    let readyCorrection
    try {
      readyCorrection = await sendReadyCorrectionEmail(orderId, identity)
    } catch (correctionError) {
      readyCorrection = { status: 'failed', error: correctionError.message || 'The correction email could not be checked or sent.' }
    }
    return { data, readyCorrection }
  }
  return { data }
}

export async function settleAndReleaseOrder(body, identity) {
  const orderId = String(body?.orderId || '').trim()
  if (!orderId) throw Object.assign(new Error('An order is required.'), { status: 400 })
  if (body?.releaseConfirmed !== true) {
    throw Object.assign(new Error('Confirm the payment collection and garment release before continuing.'), { status: 400 })
  }
  requireBranch(identity)
  const { data: order, error: orderError } = await database.from('orders')
    .select('id, branch_id, status, total_price, amount_paid, payment_status, payment_method')
    .eq('id', orderId).maybeSingle()
  if (orderError || !order) throw Object.assign(new Error('Order not found.'), { status: 404 })
  if (identity.role !== 'admin' && order.branch_id !== identity.branchId) {
    throw Object.assign(new Error('You can only collect payment for orders assigned to your branch.'), { status: 403 })
  }
  if (order.status !== 'ready') throw Object.assign(new Error('Only ready-for-pickup orders can be released.'), { status: 400 })
  const total = Number(order.total_price)
  const paid = Number(order.amount_paid || 0)
  if (!Number.isFinite(total) || total < 0 || !Number.isFinite(paid) || paid < 0) {
    throw Object.assign(new Error('This order has invalid payment data.'), { status: 400 })
  }
  const { data, error } = await database.rpc('settle_and_release_order', {
    p_order_id: order.id, p_staff_id: identity.staffId,
  })
  if (error) throw Object.assign(new Error(error.message), { status: 400, details: error })
  return { data }
}

export async function collectOrderPayment(body, identity) {
  const orderId = String(body?.orderId || '').trim()
  const amount = Number(body?.amount)
  const paymentMethod = String(body?.paymentMethod || 'cash').trim().toLowerCase()
  if (!orderId) throw Object.assign(new Error('An order is required.'), { status: 400 })
  if (!Number.isFinite(amount) || amount <= 0) {
    throw Object.assign(new Error('Enter a payment amount greater than zero.'), { status: 400 })
  }
  if (paymentMethod !== 'cash') {
    throw Object.assign(new Error('Cash is the only accepted payment method.'), { status: 400 })
  }
  requireBranch(identity)

  const { data: order, error: orderError } = await database.from('orders')
    .select('id, branch_id, status, total_price, amount_paid')
    .eq('id', orderId).maybeSingle()
  if (orderError || !order) throw Object.assign(new Error('Order not found.'), { status: 404 })
  if (identity.role !== 'admin' && order.branch_id !== identity.branchId) {
    throw Object.assign(new Error('You can only collect payment for orders assigned to your branch.'), { status: 403 })
  }
  if (['released', 'cancelled'].includes(order.status)) {
    throw Object.assign(new Error('Payments cannot be added to released or cancelled orders.'), { status: 400 })
  }
  const remaining = Math.max(0, Number(order.total_price || 0) - Number(order.amount_paid || 0))
  if (amount > remaining + 0.005) {
    throw Object.assign(new Error(`Payment exceeds the remaining balance of ₱${remaining.toLocaleString()}.`), { status: 400 })
  }

  const { data, error } = await database.rpc('collect_order_payment', {
    p_order_id: order.id,
    p_staff_id: identity.staffId,
    p_amount: amount,
    p_payment_method: paymentMethod,
  })
  if (error) throw Object.assign(new Error(error.message), { status: 400, details: error })
  return { data }
}

const reasonText = value => String(value || '').trim()

// Administrator only. Voids one payment entry recorded with the wrong amount
// and, when the correct amount is more than zero, records that amount on the
// same payment date. The wrong entry is kept, and the reason is audited.
// Administrators can correct any payment. Staff can correct only a payment
// they recorded at their branch, within the Staff payment correction window;
// the database enforces both.
export async function correctOrderPayment(body, identity) {
  const paymentId = String(body?.paymentId || '').trim()
  const correctAmount = Number(body?.correctAmount)
  const reason = reasonText(body?.reason)
  if (!paymentId) throw Object.assign(new Error('Choose the payment to correct.'), { status: 400 })
  if (!Number.isFinite(correctAmount) || correctAmount < 0) throw Object.assign(new Error('Enter the correct amount (0 or more).'), { status: 400 })
  if (!reason) throw Object.assign(new Error('Enter the reason for the correction.'), { status: 400 })
  if (reason.length > 500) throw Object.assign(new Error('Keep the reason under 500 characters.'), { status: 400 })
  const { data, error } = await database.rpc('correct_order_payment', {
    p_payment_id: paymentId, p_staff_id: identity.staffId, p_correct_amount: correctAmount, p_reason: reason,
  })
  if (error) throw Object.assign(new Error(error.message), { status: 400, details: error })
  return { data }
}

// Administrator only. Sets an item's current stock after a recount; the stock
// before and after and the reason are saved as a stock correction.
export async function correctInventoryStock(body, identity) {
  if (identity.role !== 'admin') throw Object.assign(new Error('Only an administrator can change the current stock.'), { status: 403 })
  const itemId = String(body?.itemId || '').trim()
  const newStock = Number(body?.newStock)
  const reason = reasonText(body?.reason)
  if (!itemId) throw Object.assign(new Error('An inventory item is required.'), { status: 400 })
  if (!Number.isFinite(newStock) || newStock < 0) throw Object.assign(new Error('Enter a stock of 0 or more.'), { status: 400 })
  if (!reason) throw Object.assign(new Error('Enter the reason for the stock change.'), { status: 400 })
  if (reason.length > 500) throw Object.assign(new Error('Keep the reason under 500 characters.'), { status: 400 })
  const { data: item, error: itemError } = await database.from('inventory_items').select('id, unit').eq('id', itemId).maybeSingle()
  if (itemError || !item) throw Object.assign(new Error('Inventory item not found.'), { status: 404 })
  assertWholeForUnit(item.unit, newStock, 'Current stock')
  const { data, error } = await database.rpc('correct_inventory_stock', {
    p_item_id: itemId, p_staff_id: identity.staffId, p_new_stock: newStock, p_reason: reason,
  })
  if (error) throw Object.assign(new Error(error.message), { status: 400, details: error })
  return { data }
}
