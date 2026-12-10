import { database } from '../config/supabase.js'
import { assertPhilippineMobile } from '../utils/validation.js'

const LOYALTY_CUSTOMER_BATCH_SIZE = 100

async function attachIssuedRewards(customers) {
  const customerIds = customers.map(customer => customer?.id).filter(Boolean)
  if (!customerIds.length) return customers
  // PostgREST sends an `in` filter in the request URL. A large client list
  // can exceed the URL limit and make the entire Orders page fail with 400.
  // Query in small batches and merge the results for the same response shape.
  const rewards = []
  for (let index = 0; index < customerIds.length; index += LOYALTY_CUSTOMER_BATCH_SIZE) {
    const { data, error } = await database
      .from('loyalty_rewards')
      .select('id, customer_id, reward_type, status, discount_percent, free_load_kg, earned_at, expires_at, redeemed_at, revoked_at, revoke_reason')
      .in('customer_id', customerIds.slice(index, index + LOYALTY_CUSTOMER_BATCH_SIZE))
      .order('earned_at', { ascending: false })
    // Keep the Client directory available when opening an environment that has
    // not yet run the loyalty migration.
    if (error?.code === '42P01') return customers.map(customer => ({ ...customer, loyaltyRewards: [] }))
    if (error) throw Object.assign(new Error(error.message), { status: 400, details: error })
    rewards.push(...(data || []))
  }
  const byCustomer = new Map()
  for (const reward of rewards) {
    const list = byCustomer.get(reward.customer_id) || []
    list.push(reward)
    byCustomer.set(reward.customer_id, list)
  }
  return customers.map(customer => ({ ...customer, loyaltyRewards: byCustomer.get(customer.id) || [] }))
}

export async function listVisibleCustomers(identity) {
  if (identity.role === 'admin') {
    const { data, error } = await database.from('customers').select('*').is('deleted_at', null).order('created_at', { ascending: false })
    if (error) throw Object.assign(new Error(error.message), { status: 400, details: error })
    return { data: await attachIssuedRewards(data || []) }
  }
  if (identity.role !== 'staff' || !identity.branchId) {
    throw Object.assign(new Error('Your staff account must be assigned to a branch before viewing clients.'), { status: 403 })
  }
  const { data, error } = await database
    .from('customer_branches')
    .select('customers!inner(*)')
    .is('customers.deleted_at', null)
    .eq('branch_id', identity.branchId)
    .order('last_served_at', { ascending: false })
  if (error) throw Object.assign(new Error(error.message), { status: 400, details: error })
  const customers = (data || []).map(row => row.customers).filter(customer => customer && !customer.deleted_at)
  return { data: await attachIssuedRewards(customers) }
}

export async function lookupCustomer(phone, identity) {
  const validPhone = assertPhilippineMobile(phone)
  // Archived customers are not matched: their number is treated as a new
  // customer, and create_branch_order registers a new record for it.
  const { data, error } = await database.from('customers')
    .select('id, name, phone, email')
    .eq('phone', validPhone)
    .is('deleted_at', null)
    .limit(1)
  if (error) throw Object.assign(new Error(error.message), { status: 400, details: error })
  const customer = data?.[0]
  if (!customer) return { exists: false, visible: false, customer: null, loyalty: { nextReward: null } }
  // Loyalty progression is global to the central customer identity, while the
  // directory itself remains branch-scoped. The server calculates the next
  // qualifying reward; staff cannot select, create, or override one.
  await database.rpc('expire_customer_loyalty_rewards', { p_customer_id: customer.id })
  const { data: loyaltySettings, error: settingsError } = await database.from('settings')
    .select('loyalty_enabled, loyalty_discount_milestone, loyalty_free_load_milestone, loyalty_discount_percent, loyalty_program_started_at').maybeSingle()
  if (settingsError) throw Object.assign(new Error(settingsError.message), { status: 400, details: settingsError })
  let nextReward = null
  if (loyaltySettings?.loyalty_enabled) {
    // Keep the form's reward preview consistent with create_branch_order.
    // The database will not issue another reward while a redeemed reward is
    // attached to an order that has not yet been released or cancelled.
    const { data: redeemedRewards, error: rewardsError } = await database.from('loyalty_rewards')
      .select('earned_order_id')
      .eq('customer_id', customer.id)
      .eq('status', 'redeemed')
      .not('earned_order_id', 'is', null)
    if (rewardsError) throw Object.assign(new Error(rewardsError.message), { status: 400, details: rewardsError })
    const earnedOrderIds = [...new Set((redeemedRewards || []).map(reward => reward.earned_order_id).filter(Boolean))]
    let hasPendingReward = false
    if (earnedOrderIds.length) {
      const { data: rewardOrders, error: rewardOrdersError } = await database.from('orders')
        .select('id, status')
        .in('id', earnedOrderIds)
      if (rewardOrdersError) throw Object.assign(new Error(rewardOrdersError.message), { status: 400, details: rewardOrdersError })
      hasPendingReward = (rewardOrders || []).some(order => !['released', 'cancelled'].includes(order.status))
    }

    if (!hasPendingReward) {
      let completedQuery = database.from('orders').select('id')
        .eq('customer_id', customer.id).eq('status', 'released').eq('payment_status', 'paid')
        .not('picked_up_at', 'is', null)
      if (loyaltySettings.loyalty_program_started_at) {
        completedQuery = completedQuery.gte('picked_up_at', loyaltySettings.loyalty_program_started_at)
      }
      const { data: completed, error: completedError } = await completedQuery
      if (completedError) throw Object.assign(new Error(completedError.message), { status: 400, details: completedError })
      const freeLoadMilestone = Math.max(Number(loyaltySettings.loyalty_free_load_milestone) || 10, 2)
      const position = ((completed?.length || 0) % freeLoadMilestone) + 1
      if (position === Number(loyaltySettings.loyalty_discount_milestone)) {
        nextReward = { reward_type: 'percentage_discount', discount_percent: loyaltySettings.loyalty_discount_percent }
      } else if (position === freeLoadMilestone) {
        // The free load is one load of the order's first service at its own
        // size, so the order form labels it from the selected service.
        nextReward = { reward_type: 'free_load' }
      }
    }
  }
  const loyalty = { nextReward }
  if (identity.role === 'admin') return { exists: true, visible: true, customer, loyalty }
  const { data: association } = await database.from('customer_branches').select('customer_id').eq('customer_id', customer.id).eq('branch_id', identity.branchId).maybeSingle()
  // The client directory remains branch-scoped, but an exact phone match in
  // the order form may safely hydrate the name/email to prevent duplicates.
  return { exists: true, visible: Boolean(association), customer, loyalty }
}

// Administrator only. Merges a duplicate customer record into the record to
// keep: its orders, loyalty rewards and branch links move over, the duplicate
// is archived and marked as merged, and the reason is audited. The database
// function does all of it in one transaction.
export async function mergeCustomers(body, identity) {
  if (identity?.role !== 'admin') throw Object.assign(new Error('Only an administrator can merge customer records.'), { status: 403 })
  const keepId = String(body?.keepId || '').trim()
  const removeId = String(body?.removeId || '').trim()
  const reason = String(body?.reason || '').trim()
  if (!keepId || !removeId) throw Object.assign(new Error('Choose the record to keep and the duplicate to merge into it.'), { status: 400 })
  if (keepId === removeId) throw Object.assign(new Error('Choose two different customer records.'), { status: 400 })
  if (!reason) throw Object.assign(new Error('Enter the reason for the merge.'), { status: 400 })
  if (reason.length > 500) throw Object.assign(new Error('Keep the reason under 500 characters.'), { status: 400 })
  const { data, error } = await database.rpc('merge_customers', {
    p_keep_id: keepId, p_remove_id: removeId, p_staff_id: identity.staffId, p_reason: reason,
  })
  if (error) throw Object.assign(new Error(error.message), { status: 400, details: error })
  return { data }
}
