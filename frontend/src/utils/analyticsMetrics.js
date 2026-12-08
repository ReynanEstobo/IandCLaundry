import { eachDayOfInterval, format, startOfDay } from 'date-fns'
import { paymentTimestamp, recordedPaymentAmount } from './businessForecast.js'

export function dataOrigin(record) {
  return record?.data_origin || 'live'
}

export function isLiveOperationalRecord(record) {
  return dataOrigin(record) === 'live'
}

export function isVerifiedAggregateRecord(record) {
  return dataOrigin(record) !== 'demo'
}

/**
 * Service demand, weight and sales come from records whose service, weight and
 * amount are real: orders recorded in the system and the client's logbook
 * transactions (August 1 to November 5, 2026). Logbook records do not identify
 * the customer or the time, so customer and turnaround indicators stay live.
 */
export function isClientServiceRecord(record) {
  const origin = dataOrigin(record)
  return origin === 'live' || origin === 'client_logbook'
}

function uniqueOrders(orders = []) {
  const seen = new Set()
  return orders.filter((order, index) => {
    if (!order || order.status === 'cancelled') return false
    const identity = order.id || `row:${index}`
    if (seen.has(identity)) return false
    seen.add(identity)
    return true
  })
}

/**
 * Demand is based on orders created, while revenue is based on every valid
 * payment collection. Installments therefore cannot inflate order volume.
 */
/**
 * Forecasts learn only from days the shop was actually recording. Days in the
 * selected range before the first order or payment are left out (for example
 * January to the month the system went live, in a This-year view); a quiet
 * day after that still counts as a real day with zero orders.
 */
export function fromFirstRecordedDay(history = []) {
  const first = history.findIndex(day => (Number(day?.orders) || 0) > 0 || (Number(day?.revenue) || 0) > 0)
  return first < 0 ? [] : history.slice(first)
}

export function analyticsDailyHistory(orders = [], payments = [], periodStart = null, periodEnd = null) {
  const totals = new Map()
  if (periodStart && periodEnd && +new Date(periodStart) <= +new Date(periodEnd)) {
    eachDayOfInterval({ start: startOfDay(new Date(periodStart)), end: startOfDay(new Date(periodEnd)) })
      .forEach(date => totals.set(format(date, 'yyyy-MM-dd'), { date: format(date, 'yyyy-MM-dd'), revenue: 0, orders: 0 }))
  }
  const dayFor = date => {
    const key = format(new Date(date), 'yyyy-MM-dd')
    const current = totals.get(key) || { date: key, revenue: 0, orders: 0 }
    totals.set(key, current)
    return current
  }

  uniqueOrders(orders).forEach(order => {
    if (!order.created_at || Number.isNaN(+new Date(order.created_at))) return
    dayFor(order.created_at).orders += 1
  })

  payments.forEach(payment => {
    const paidAt = paymentTimestamp(payment)
    const amount = recordedPaymentAmount(payment)
    if (!paidAt || Number.isNaN(+new Date(paidAt)) || amount <= 0 || payment.orders?.status === 'cancelled') return
    dayFor(paidAt).revenue += amount
  })

  return [...totals.values()].sort((a, b) => a.date.localeCompare(b.date))
}

/**
 * Branch order counts come from unique orders. Payment rows contribute only
 * revenue, so a deposit plus a balance payment remains one order.
 */
export function branchPerformance(orders = [], payments = []) {
  const branches = new Map()
  const branchFor = name => {
    const key = name || 'Unassigned'
    const current = branches.get(key) || { name: key, orders: 0, revenue: 0 }
    branches.set(key, current)
    return current
  }

  uniqueOrders(orders).forEach(order => {
    branchFor(order.branch).orders += 1
  })

  payments.forEach(payment => {
    if (payment.orders?.status === 'cancelled') return
    const amount = recordedPaymentAmount(payment)
    if (amount <= 0) return
    branchFor(payment.orders?.branch || payment.branch).revenue += amount
  })

  return [...branches.values()]
}

