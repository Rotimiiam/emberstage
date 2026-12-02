// Paystack ledger: binding verified payments to a workspace inside one
// transaction. Callback verification and webhooks both enter through
// applyPaidTransaction; metadata never selects a workspace.
import { config } from './config.js';
import * as db from './db.js';
import { getWorkspaceEntitlement, paystackMode } from './entitlements.js';
import { paymentPlanCode, paystackRequest, validatePaidTransaction } from './paystack-client.js';

const PRO_AMOUNT = 300000;
const MAX_PERIOD = 32 * 86400000;

export function addOneMonthClamped(date) {
  const d = new Date(date);
  const currentMonth = d.getUTCMonth();
  d.setUTCMonth(currentMonth + 1);
  if (d.getUTCMonth() !== (currentMonth + 1) % 12) {
    d.setUTCDate(0);
  }
  return d;
}

function invoicePeriodIsValid(invoice, data, start, end) {
  const spanOk = Number.isFinite(start) && Number.isFinite(end) && end > start && end - start <= MAX_PERIOD;
  const amountOk = invoice.amount === undefined || invoice.amount === PRO_AMOUNT;
  const domainOk = invoice.domain === undefined || invoice.domain === data.domain;
  return spanOk && end <= Date.parse(data.paid_at) + MAX_PERIOD && amountOk && domainOk;
}

function invoicePeriodEnd(invoice, data) {
  if (!invoice?.period_end && !invoice?.period_start) return null;
  const start = Date.parse(invoice.period_start);
  const end = Date.parse(invoice.period_end);
  if (!invoicePeriodIsValid(invoice, data, start, end)) throw new Error('Invalid paid invoice period.');
  return new Date(end).toISOString();
}

function checkoutMatchesPayment(checkout, data) {
  return checkout.plan_code === paymentPlanCode(data) &&
    checkout.amount === data.amount &&
    checkout.currency === data.currency &&
    checkout.mode === data.domain;
}

function subscriptionMatchesPayment(subscription, data, workspaceId) {
  const ownerOk = !subscription.workspace_id || subscription.workspace_id === workspaceId;
  return subscription.customer_code === data.customer.customer_code &&
    subscription.plan_code === paymentPlanCode(data) &&
    subscription.mode === data.domain &&
    ownerOk;
}

function paymentIsBound({ checkout, subscription, workspaceId, data }) {
  if (!workspaceId) return false;
  if (checkout && !checkoutMatchesPayment(checkout, data)) return false;
  if (subscription && !subscriptionMatchesPayment(subscription, data, workspaceId)) return false;
  return true;
}

function reconcileExistingPayment(previous, { reference, workspaceId, invoiceEnd, data }) {
  if (previous.reference !== reference || previous.workspace_id !== workspaceId) throw new Error('Payment reference conflict.');
  if (invoiceEnd && previous.paid_until !== invoiceEnd) {
    db.run('UPDATE paystack_payments SET paid_until = ? WHERE reference = ?', [invoiceEnd, reference]);
    const latest = db.queryOne('SELECT MAX(paid_until) AS paid_until FROM paystack_payments WHERE workspace_id = ? AND mode = ?', [workspaceId, data.domain]);
    db.run('UPDATE workspaces SET paid_until = ? WHERE id = ?', [latest.paid_until, workspaceId]);
  }
  return getWorkspaceEntitlement(workspaceId);
}

function recordPaidTransaction({ checkout, workspaceId, invoiceEnd, reference, data }) {
  const paidUntil = invoiceEnd || addOneMonthClamped(data.paid_at).toISOString();
  db.run(`INSERT INTO paystack_payments (reference, transaction_id, workspace_id, customer_code, plan_code, mode, paid_at, paid_until)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [reference, String(data.id), workspaceId, data.customer.customer_code,
    paymentPlanCode(data), data.domain, new Date(data.paid_at).toISOString(), paidUntil]);
  const current = db.queryOne('SELECT paid_until, paystack_status FROM workspaces WHERE id = ?', [workspaceId]);
  const nextPaidUntil = Date.parse(current.paid_until) > Date.parse(paidUntil) ? current.paid_until : paidUntil;
  db.run(`UPDATE workspaces SET paid_until = ?, paystack_customer_code = ?,
    paystack_status = CASE WHEN paystack_status IN ('none', 'past_due') THEN 'active' ELSE paystack_status END,
    max_devices = 3, max_destinations = 3 WHERE id = ?`, [nextPaidUntil, data.customer.customer_code, workspaceId]);
  if (checkout) db.run("UPDATE paystack_checkouts SET status = 'verified', updated_at = ? WHERE reference = ?", [new Date().toISOString(), reference]);
  db.logAudit({ workspaceId, action: 'billing.payment_verified', details: { reference, paidUntil: nextPaidUntil } });
  return getWorkspaceEntitlement(workspaceId);
}

// A renewal requires an already bound subscription; a first payment requires a
// checkout. Neither path ever guesses the workspace.
export function applyPaidTransaction(data, reference, subscriptionCode = null, invoice = null) {
  validatePaidTransaction(data, reference);
  const invoiceEnd = invoicePeriodEnd(invoice, data);
  return db.transaction(() => {
    const checkout = db.queryOne('SELECT * FROM paystack_checkouts WHERE reference = ?', [reference]);
    const subscription = subscriptionCode && db.queryOne('SELECT * FROM paystack_subscriptions WHERE subscription_code = ?', [subscriptionCode]);
    const workspaceId = checkout?.workspace_id || subscription?.workspace_id;
    if (!paymentIsBound({ checkout, subscription, workspaceId, data })) {
      throw new Error('Payment is not bound to this workspace.');
    }
    if (!checkout && !invoiceEnd) throw new Error('Renewal requires a verified invoice period.');
    const previous = db.queryOne('SELECT * FROM paystack_payments WHERE reference = ? OR (mode = ? AND transaction_id = ?)',
      [reference, data.domain, String(data.id)]);
    if (previous) {
      return reconcileExistingPayment(previous, { reference, workspaceId, invoiceEnd, data });
    }
    return recordPaidTransaction({ checkout, workspaceId, invoiceEnd, reference, data });
  });
}

function rememberableSubscription(code, customer, data) {
  return /^SUB_[a-zA-Z0-9]+$/.test(code || '') &&
    /^CUS_[a-zA-Z0-9]+$/.test(customer || '') &&
    paymentPlanCode(data) === config.PAYSTACK_PLAN_CODE &&
    data.domain === paystackMode();
}

function existingSubscriptionMatches(existing, customer, data) {
  return existing.customer_code === customer &&
    existing.plan_code === paymentPlanCode(data) &&
    existing.mode === data.domain;
}

export function rememberSubscription(data) {
  const code = data.subscription_code;
  const customer = data.customer?.customer_code;
  if (!rememberableSubscription(code, customer, data)) return null;
  const existing = db.queryOne('SELECT * FROM paystack_subscriptions WHERE subscription_code = ?', [code]);
  if (existing && !existingSubscriptionMatches(existing, customer, data)) {
    throw new Error('Subscription ownership mismatch.');
  }
  db.run(`INSERT OR IGNORE INTO paystack_subscriptions (subscription_code, customer_code, plan_code, mode, status)
    VALUES (?, ?, ?, ?, ?)`, [code, customer, paymentPlanCode(data), data.domain, 'pending']);
  return code;
}

function remoteMatchesSubscription(remote, subscription, code) {
  return remote.subscription_code === code &&
    remote.customer?.customer_code === subscription.customer_code &&
    paymentPlanCode(remote) === subscription.plan_code &&
    remote.domain === subscription.mode;
}

async function fetchSubscriptionInvoice(subscription, code) {
  const remote = await paystackRequest(`/subscription/${encodeURIComponent(code)}`);
  if (!remoteMatchesSubscription(remote, subscription, code)) throw new Error('Subscription ownership mismatch.');
  return remote.most_recent_invoice;
}

function resolvedReference(transaction) {
  return transaction?.reference;
}

async function transactionReference(transaction) {
  const reference = resolvedReference(transaction);
  if (reference) return reference;
  if (!/^\d+$/.test(String(transaction?.id || transaction || ''))) return reference;
  const fetched = await paystackRequest(`/transaction/${encodeURIComponent(transaction?.id || transaction)}`);
  return fetched.reference;
}

function subscriptionBindingConflicts({ subscription, workspace, payment, code, oldSubscription }) {
  const tenantMismatch = !!subscription.workspace_id && subscription.workspace_id !== payment.workspace_id;
  const replacementConflict = !!workspace.paystack_subscription_id &&
    workspace.paystack_subscription_id !== code &&
    oldSubscription?.status !== 'disabled';
  return tenantMismatch || replacementConflict;
}

// Paystack's subscription.create can precede charge.success and usually has no
// checkout reference. Resolve its actual invoice transaction, never guess using
// customer/email/timestamps (customers can own several workspaces).
export async function bindPaystackSubscription(code, invoice = null) {
  const subscription = db.queryOne('SELECT * FROM paystack_subscriptions WHERE subscription_code = ?', [code]);
  if (!subscription) throw new Error('Subscription not recognized.');
  const resolvedInvoice = invoice || await fetchSubscriptionInvoice(subscription, code);
  const transaction = resolvedInvoice?.transaction;
  const reference = await transactionReference(transaction);
  if (!reference || resolvedInvoice.paid !== 1 && resolvedInvoice.paid !== true) {
    throw new Error('Subscription payment association is pending.');
  }
  const paid = await paystackRequest(`/transaction/verify/${encodeURIComponent(reference)}`);
  validatePaidTransaction(paid, reference);
  if (paid.customer.customer_code !== subscription.customer_code) throw new Error('Subscription customer mismatch.');
  applyPaidTransaction(paid, reference, code, resolvedInvoice);
  const payment = db.queryOne('SELECT * FROM paystack_payments WHERE reference = ?', [reference]);
  db.transaction(() => {
    const current = db.queryOne('SELECT * FROM paystack_subscriptions WHERE subscription_code = ?', [code]);
    const workspace = db.queryOne('SELECT paystack_subscription_id FROM workspaces WHERE id = ?', [payment.workspace_id]);
    const oldSubscription = workspace.paystack_subscription_id && db.queryOne('SELECT status FROM paystack_subscriptions WHERE subscription_code = ?', [workspace.paystack_subscription_id]);
    if (subscriptionBindingConflicts({ subscription, workspace, payment, code, oldSubscription })) {
      throw new Error('Subscription binding conflict.');
    }
    const status = current.status === 'pending' ? 'active' : current.status;
    db.run('UPDATE paystack_subscriptions SET workspace_id = ?, status = ? WHERE subscription_code = ?', [payment.workspace_id, status, code]);
    db.run('UPDATE workspaces SET paystack_subscription_id = ?, cancel_at_period_end = ?, paystack_status = ? WHERE id = ?',
      [code, current.cancel_at_period_end, status, payment.workspace_id]);
  });
}
