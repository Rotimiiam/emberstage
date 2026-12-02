// Workspace entitlements and Paystack payment-mode detection. A provider status
// or a legacy Stripe column is never proof of payment.
import { config } from './config.js';
import * as db from './db.js';

export function paystackMode() {
  const key = config.PAYSTACK_SECRET_KEY || '';
  return /^sk_live_/.test(key) ? 'live' : /^sk_test_/.test(key) ? 'test' : 'unconfigured';
}

export function isPaystackConfigured() {
  return !!(
    /^sk_(test|live)_\S+$/.test(config.PAYSTACK_SECRET_KEY || '') &&
    config.PAYSTACK_PLAN_CODE &&
    String(config.PAYSTACK_PLAN_AMOUNT) === '300000' &&
    config.PAYSTACK_CURRENCY === 'NGN'
  );
}

function freeEntitlement() {
  return {
    plan: 'free',
    paidUntil: null,
    cancelAtPeriodEnd: false,
    canStream: false,
    maxDevices: 0,
    maxDestinations: 0,
    maxActiveBroadcasts: 0,
    subscriptionStatus: 'none',
    manageAvailable: false
  };
}

function paidUntilIsActive(paidUntil) {
  const end = Date.parse(paidUntil);
  return Number.isFinite(end) && end > Date.now();
}

function paymentModeMatches(workspaceId, paidUntil) {
  const payments = db.queryOne(`SELECT COUNT(*) AS count, MAX(CASE WHEN mode = ? THEN paid_until END) AS mode_paid_until
    FROM paystack_payments WHERE workspace_id = ?`, [paystackMode(), workspaceId]);
  return !payments.count || Date.parse(payments.mode_paid_until) >= Date.parse(paidUntil);
}

export function getWorkspaceEntitlement(workspaceId) {
  const workspace = db.queryOne('SELECT * FROM workspaces WHERE id = ?', [workspaceId]);
  if (!workspace) {
    return freeEntitlement();
  }

  const paidUntil = workspace.paid_until || null;
  const cancelAtPeriodEnd = !!workspace.cancel_at_period_end;
  const paystackStatus = workspace.paystack_status || 'none';
  const isPro = paidUntilIsActive(paidUntil) && paystackStatus !== 'suspended' && paymentModeMatches(workspaceId, paidUntil);

  return {
    plan: isPro ? 'pro' : 'free',
    paidUntil,
    cancelAtPeriodEnd,
    canStream: isPro,
    maxDevices: isPro ? 3 : 0,
    maxDestinations: isPro ? 3 : 0,
    maxActiveBroadcasts: isPro ? 1 : 0,
    subscriptionStatus: paystackStatus,
    manageAvailable: !!db.queryOne('SELECT 1 FROM paystack_subscriptions WHERE subscription_code = ? AND workspace_id = ? AND mode = ?',
      [workspace.paystack_subscription_id, workspaceId, paystackMode()])
  };
}

export function getStrictWorkspaceEntitlement(workspaceId) {
  return getWorkspaceEntitlement(workspaceId);
}
