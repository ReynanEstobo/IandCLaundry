import { apiFetch } from './client'

export async function createBranchOrder(payload) {
  return apiFetch('/api/orders/create', { method: 'POST', body: JSON.stringify(payload) })
}

export async function getOrdersPage({ page = 0, pageSize = 10, status = '', search = '' } = {}) {
  const parameters = new URLSearchParams({ page: String(page), pageSize: String(pageSize) })
  if (status) parameters.set('status', status)
  if (search) parameters.set('search', search)
  return apiFetch(`/api/orders/page?${parameters.toString()}`)
}

export async function getCustomersPage({ page = 0, pageSize = 10, search = '', sort = null, direction = 'asc' } = {}) {
  const parameters = new URLSearchParams({ page: String(page), pageSize: String(pageSize) })
  if (search) parameters.set('search', search)
  if (sort) {
    parameters.set('sort', sort)
    parameters.set('direction', direction === 'desc' ? 'desc' : 'asc')
  }
  return apiFetch(`/api/customers/page?${parameters.toString()}`)
}

export async function getInventoryPage({ page = 0, pageSize = 25, branch = '', search = '' } = {}) {
  const parameters = new URLSearchParams({ page: String(page), pageSize: String(pageSize) })
  if (branch && branch !== 'all') parameters.set('branch', branch)
  if (search) parameters.set('search', search)
  return apiFetch(`/api/inventory/page?${parameters.toString()}`)
}

export async function cancelBranchOrder(orderId, reason) {
  return apiFetch('/api/orders/cancel', { method: 'POST', body: JSON.stringify({ orderId, reason }) })
}

export async function settleAndReleaseBranchOrder(orderId) {
  return apiFetch('/api/orders/settle-and-release', { method: 'POST', body: JSON.stringify({ orderId, releaseConfirmed: true }) })
}

export async function collectBranchOrderPayment(orderId, amount, paymentMethod) {
  return apiFetch('/api/orders/collect-payment', { method: 'POST', body: JSON.stringify({ orderId, amount, paymentMethod }) })
}

export async function transitionBranchOrder(orderId, status, correctionReason = '', releaseConfirmed = false) {
  return apiFetch('/api/orders/transition', { method: 'POST', body: JSON.stringify({ orderId, status, correctionReason, releaseConfirmed }) })
}

export async function transitionOrderServiceItem(orderItemId, status) {
  return apiFetch('/api/orders/items/transition', { method: 'POST', body: JSON.stringify({ orderItemId, status }) })
}

export async function transitionAllOrderServiceItems(orderId, status) {
  return apiFetch('/api/orders/items/transition-all', { method: 'POST', body: JSON.stringify({ orderId, status }) })
}

export async function restockBranchInventory(payload) {
  return apiFetch('/api/inventory/restock', { method: 'POST', body: JSON.stringify(payload) })
}

export async function createBranchInventoryItem(payload) {
  return apiFetch('/api/inventory/create', { method: 'POST', body: JSON.stringify(payload) })
}

export async function getVisibleCustomers() {
  return apiFetch('/api/customers/visible')
}

export async function lookupCustomerByPhone(phone) {
  return apiFetch(`/api/customers/lookup?phone=${encodeURIComponent(phone)}`)
}

export async function getLoyaltyRewards() {
  return apiFetch('/api/loyalty/rewards')
}

export async function revokeLoyaltyReward(rewardId, reason) {
  return apiFetch('/api/loyalty/revoke', { method: 'POST', body: JSON.stringify({ rewardId, reason }) })
}

// Changes the supplies of one service while its order is still "Received".
export async function updateOrderItemSupplies(orderItemId, supplies) {
  return apiFetch('/api/orders/items/supplies', { method: 'POST', body: JSON.stringify({ orderItemId, supplies }) })
}

// Administrator only: corrects one payment entry, with a required reason.
export async function correctOrderPayment(paymentId, correctAmount, reason) {
  return apiFetch('/api/orders/correct-payment', { method: 'POST', body: JSON.stringify({ paymentId, correctAmount, reason }) })
}

// Administrator only: sets an item's current stock after a recount, with a required reason.
export async function correctInventoryStock(itemId, newStock, reason) {
  return apiFetch('/api/inventory/correct-stock', { method: 'POST', body: JSON.stringify({ itemId, newStock, reason }) })
}

export async function mergeCustomerRecords(keepId, removeId, reason) {
  return apiFetch('/api/customers/merge', { method: 'POST', body: JSON.stringify({ keepId, removeId, reason }) })
}
