// Paystack billing routes. HTTP contracts, status codes and markers are
// unchanged; the handler bodies are the original ones.
import { config } from './config.js';
import * as db from './db.js';
import crypto from 'node:crypto';
import { getWorkspaceEntitlement, isPaystackConfigured, paystackMode } from './entitlements.js';
import { safePaystackUrl, paystackRequest, verifyPaystackPlan } from './paystack-client.js';
import { applyPaidTransaction, rememberSubscription, bindPaystackSubscription } from './paystack-ledger.js';

export function installBillingRoutes({ addRoute, json, readBody }) {
function entitlementPayload(entitlement) {
  return {
    plan: entitlement.plan,
    paidUntil: entitlement.paidUntil,
    cancelAtPeriodEnd: entitlement.cancelAtPeriodEnd,
    canStream: entitlement.canStream,
    maxDevices: entitlement.maxDevices,
    maxDestinations: entitlement.maxDestinations,
    maxActiveBroadcasts: entitlement.maxActiveBroadcasts
  };
}

function subscriptionPayload(entitlement) {
  return { status: entitlement.subscriptionStatus, manageAvailable: entitlement.manageAvailable };
}

function checkoutMode() {
  if (!config.PAYSTACK_SECRET_KEY) return 'unconfigured';
  return config.PAYSTACK_SECRET_KEY.startsWith('sk_live_') ? 'live' : 'test';
}

function pendingCheckoutPlanMismatch(pending) {
  return pending.plan_code !== config.PAYSTACK_PLAN_CODE ||
    pending.mode !== paystackMode() ||
    pending.amount !== 300000 ||
    pending.currency !== 'NGN';
}

function hasExistingSubscription(workspace, paidCheckout) {
  if (!workspace.paystack_subscription_id && !paidCheckout) return false;
  return workspace.paystack_status !== 'disabled';
}

function assertNoExistingSubscription(workspaceId) {
  const entitlement = getWorkspaceEntitlement(workspaceId);
  if (entitlement.plan === 'pro') {
    throw Object.assign(new Error('Workspace already has an active subscription'), { status: 409 });
  }
  const workspace = db.queryOne('SELECT paystack_subscription_id, paystack_status FROM workspaces WHERE id = ?', [workspaceId]);
  const paidCheckout = db.queryOne("SELECT reference FROM paystack_checkouts WHERE workspace_id = ? AND status = 'verified' LIMIT 1", [workspaceId]);
  if (hasExistingSubscription(workspace, paidCheckout)) {
    throw Object.assign(new Error('Manage the existing subscription before starting another checkout.'), { status: 409 });
  }
}

// A pending checkout is reused only when it matches the configured plan and has a safe URL.
function reusablePendingCheckout(workspaceId) {
  const pending = db.queryOne(
    `SELECT * FROM paystack_checkouts WHERE workspace_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1`,
    [workspaceId]
  );
  if (!pending) return null;
  if (pendingCheckoutPlanMismatch(pending)) {
    throw Object.assign(new Error('An existing checkout requires reconciliation.'), { status: 409 });
  }
  if (pending.checkout_url && safePaystackUrl(pending.checkout_url)) return { url: pending.checkout_url, reference: pending.reference };
  throw Object.assign(new Error('Checkout initialization is pending; verify this reference before retrying.'), { status: 409, reference: pending.reference });
}

function beginCheckout(workspaceId) {
  return db.transaction(() => {
    assertNoExistingSubscription(workspaceId);
    const reusable = reusablePendingCheckout(workspaceId);
    if (reusable) return reusable;

    const reference = 'ref_' + crypto.randomBytes(8).toString('hex');
    const mode = config.PAYSTACK_SECRET_KEY.startsWith('sk_live_') ? 'live' : 'test';
    const now = new Date().toISOString();
    db.run(
      `INSERT INTO paystack_checkouts (reference, workspace_id, plan_code, amount, currency, mode, status, checkout_url, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`,
      [reference, workspaceId, config.PAYSTACK_PLAN_CODE, 300000, 'NGN', mode, now, now]
    );
    return { reference, mode };
  });
}

async function initializeCheckout(req, workspaceId, reference) {
  const data = await paystackRequest('/transaction/initialize', {
      email: req.authContext.user.email,
      amount: '300000',
      currency: 'NGN',
      plan: config.PAYSTACK_PLAN_CODE,
      reference: reference,
      callback_url: `${new URL(config.APP_BASE_URL).origin}/app?billing=return&workspaceId=${encodeURIComponent(workspaceId)}#workspace`,
      metadata: { workspace_id: workspaceId, reference: reference }
  });
  const authUrl = data.authorization_url;
  if (data.reference !== reference || !safePaystackUrl(authUrl)) return null;
  db.run(
    `UPDATE paystack_checkouts SET checkout_url = ?, updated_at = ? WHERE reference = ?`,
    [authUrl, new Date().toISOString(), reference]
  );
  return authUrl;
}

function checkoutFailure(res, err, initializedReference) {
  return json(res, {
    error: err.message || 'Failed to initialize checkout with Paystack',
    reference: err.reference || initializedReference
  }, err.status || 503);
}

function readCheckoutReference(bodyText) {
  try {
    const parsed = JSON.parse(bodyText || '{}');
    return parsed.reference || '';
  } catch (e) {
    return '';
  }
}

function webhookAlreadyProcessed(eventId) {
  return db.queryOne('SELECT COUNT(*) as count FROM processed_webhook_events WHERE id = ?', [eventId]).count > 0;
}

function signatureVerified(rawBody, signatureHeader) {
  const expectedSignature = crypto.createHmac('sha512', config.PAYSTACK_SECRET_KEY).update(rawBody).digest('hex');
  try {
    return typeof signatureHeader === 'string' && crypto.timingSafeEqual(
      Buffer.from(expectedSignature, 'hex'),
      Buffer.from(signatureHeader, 'hex')
    );
  } catch (err) {
    return false;
  }
}

async function webhookChargeSuccess(data, code) {
  if (!data.reference) throw new Error('Missing payment reference.');
  const paid = await paystackRequest(`/transaction/verify/${encodeURIComponent(data.reference)}`);
  applyPaidTransaction(paid, data.reference, code);
}

async function webhookSubscriptionCreate(data) {
  const remembered = rememberSubscription(data);
  if (!remembered) return { ignored: true };
  await bindPaystackSubscription(remembered);
}

async function webhookInvoiceUpdate(data, code) {
  if (!code) throw new Error('Subscription association is pending.');
  if (!db.queryOne('SELECT subscription_code FROM paystack_subscriptions WHERE subscription_code = ?', [code])) {
    const remote = await paystackRequest(`/subscription/${encodeURIComponent(code)}`);
    if (rememberSubscription(remote) !== code) throw new Error('Subscription mismatch.');
  }
  await bindPaystackSubscription(code, data);
}

function noticeStatus(eventType) {
  if (eventType === 'invoice.payment_failed') return 'past_due';
  return eventType === 'subscription.disable' ? 'disabled' : 'non_renewing';
}

function noticeCancelled(eventType, subscription) {
  if (eventType !== 'invoice.payment_failed') return true;
  return Boolean(subscription.cancel_at_period_end);
}

function webhookStatusNotice(eventType, data, code) {
  const subscription = code && db.queryOne('SELECT * FROM paystack_subscriptions WHERE subscription_code = ?', [code]);
  if (!subscription || subscription.mode !== data.domain) throw new Error('Subscription association is pending.');
  const status = noticeStatus(eventType);
  const cancelled = noticeCancelled(eventType, subscription);
  db.transaction(() => {
    db.run('UPDATE paystack_subscriptions SET status = ?, cancel_at_period_end = ? WHERE subscription_code = ?', [status, Number(cancelled), code]);
    if (subscription.workspace_id) db.run(`UPDATE workspaces SET paystack_status = ?, cancel_at_period_end = ?
      WHERE id = ? AND paystack_subscription_id = ?`, [status, Number(cancelled), subscription.workspace_id, code]);
  });
}

const WEBHOOK_NOTICE_EVENTS = ['subscription.not_renew', 'subscription.disable', 'invoice.payment_failed'];

function isPaidInvoiceUpdate(eventType, data) {
  if (eventType !== 'invoice.update') return false;
  return data.paid === 1 || data.paid === true;
}

async function applyWebhookEvent(eventType, data, code) {
  if (eventType === 'charge.success') return webhookChargeSuccess(data, code);
  if (eventType === 'subscription.create') return webhookSubscriptionCreate(data);
  if (isPaidInvoiceUpdate(eventType, data)) return webhookInvoiceUpdate(data, code);
  if (WEBHOOK_NOTICE_EVENTS.includes(eventType)) return webhookStatusNotice(eventType, data, code);
  return null;
}

// 14.2. Public: GET Paystack plan configuration
addRoute('GET', '/api/billing/plan', async (req, res) => {
  let configured = false;
  const mode = checkoutMode();
  let checkoutUnavailableReason = null;
  try { await verifyPaystackPlan(); configured = true; }
  catch (err) { checkoutUnavailableReason = err.message; }
  return json(res, {
    plan: {
      name: 'Emberstage Pro',
      amount: 300000,
      currency: 'NGN',
      interval: 'monthly',
      maxDevices: 3,
      maxDestinations: 3,
      maxActiveBroadcasts: 1
    },
    checkoutAvailable: configured,
    checkoutUnavailableReason,
    mode
  });
}, null, false);

// 14.3. Workspace Billing: GET Workspace Billing/Entitlement Details
addRoute('GET', '/api/workspaces/:workspaceId/billing', async (req, res) => {
  let configured = false;
  const mode = checkoutMode();
  let checkoutUnavailableReason = null;
  try { await verifyPaystackPlan(); configured = true; }
  catch (err) { checkoutUnavailableReason = err.message; }

  const entitlement = getWorkspaceEntitlement(req.workspaceId);

  return json(res, {
    plan: {
      name: 'Emberstage Pro',
      amount: 300000,
      currency: 'NGN',
      interval: 'monthly',
      maxDevices: 3,
      maxDestinations: 3,
      maxActiveBroadcasts: 1
    },
    checkoutAvailable: configured,
    checkoutUnavailableReason,
    mode,
    entitlement: entitlementPayload(entitlement),
    subscription: subscriptionPayload(entitlement)
  });
}, ['owner', 'operator', 'finance'], true);

// 15. Workspace Billing: Paystack Checkout
addRoute('POST', '/api/workspaces/:workspaceId/billing/checkout', async (req, res) => {
  if (!isPaystackConfigured()) {
    return json(res, { error: 'Paystack subscription billing is not configured or configured with incorrect plan parameters.' }, 503);
  }

  const workspaceId = req.workspaceId;
  let initializedReference = null;
  try {
    await verifyPaystackPlan();
    const result = beginCheckout(workspaceId);

    if (result.url) {
      return json(res, { success: true, url: result.url, reference: result.reference });
    }

    const { reference } = result;
    initializedReference = reference;
    const authUrl = await initializeCheckout(req, workspaceId, reference);
    if (!authUrl) {
      return json(res, { error: 'Invalid authorization URL received from payment provider' }, 500);
    }
    return json(res, { success: true, url: authUrl, reference });
  } catch (err) {
    if (initializedReference && err.definiteRejection) {
      db.run("UPDATE paystack_checkouts SET status = 'failed', updated_at = ? WHERE reference = ?", [new Date().toISOString(), initializedReference]);
    }
    return checkoutFailure(res, err, initializedReference);
  }
}, ['owner', 'finance'], true);

// 15.2. Workspace Billing: Paystack Verify Reference
addRoute('POST', '/api/workspaces/:workspaceId/billing/verify', async (req, res) => {
  if (!isPaystackConfigured()) {
    return json(res, { error: 'Paystack subscription billing is not configured or configured with incorrect plan parameters.' }, 503);
  }

  const workspaceId = req.workspaceId;
  let bodyText = '';
  try {
    bodyText = await readBody(req);
  } catch (e) {}

  const reference = readCheckoutReference(bodyText);

  if (typeof reference !== 'string' || !/^[a-zA-Z0-9._=-]{1,150}$/.test(reference)) {
    return json(res, { error: 'Missing reference parameter' }, 400);
  }

  const checkout = db.queryOne('SELECT * FROM paystack_checkouts WHERE reference = ?', [reference]);
  if (!checkout) {
    return json(res, { error: 'Checkout reference not found' }, 404);
  }
  if (checkout.workspace_id !== workspaceId) {
    return json(res, { error: 'Forbidden: Checkout reference belongs to a different workspace' }, 403);
  }

  const verifiedCheckout = checkout.status === 'verified' &&
    db.queryOne('SELECT reference FROM paystack_payments WHERE reference = ?', [reference]);
  if (verifiedCheckout) {
    if (checkout.mode !== paystackMode() || checkout.plan_code !== config.PAYSTACK_PLAN_CODE) {
      return json(res, { error: 'Checkout belongs to a different payment configuration.' }, 400);
    }
    const entitlement = getWorkspaceEntitlement(workspaceId);
    return json(res, { verified: true, entitlement: entitlementPayload(entitlement), subscription: subscriptionPayload(entitlement) });
  }

  try {
    const data = await paystackRequest(`/transaction/verify/${encodeURIComponent(reference)}`);
    if (data.status !== 'success') {
      return json(res, { verified: false, message: 'Transaction is not successful or still pending on Paystack.' });
    }
    const entitlement = applyPaidTransaction(data, reference);

    return json(res, { verified: true, entitlement: entitlementPayload(entitlement), subscription: subscriptionPayload(entitlement) });
  } catch (err) {
    return json(res, { error: 'Payment could not be verified. No access was granted.' }, 400);
  }
}, ['owner', 'finance'], true);

// 16. Workspace Billing: Paystack subscription management
addRoute('POST', '/api/workspaces/:workspaceId/billing/portal', async (req, res) => {
  if (!config.PAYSTACK_SECRET_KEY) {
    return json(res, { error: 'Paystack integration is not configured. Please contact support.' }, 503);
  }

  const workspace = db.queryOne('SELECT paystack_subscription_id FROM workspaces WHERE id = ?', [req.workspaceId]);
  const subId = workspace?.paystack_subscription_id;
  if (!subId || !getWorkspaceEntitlement(req.workspaceId).manageAvailable) {
    return json(res, { error: 'No active subscription found. Please complete subscription first.' }, 400);
  }

  try {
    const subscriptionCode = encodeURIComponent(subId);
    const data = await paystackRequest(`/subscription/${subscriptionCode}/manage/link`);
    if (!safePaystackUrl(data.link)) return json(res, { error: 'Invalid subscription management URL' }, 502);
    return json(res, { success: true, url: data.link });
  } catch (err) {
    return json(res, { error: 'Failed to contact Paystack API' }, 500);
  }
}, ['owner', 'finance'], true);

// 17. Public: Paystack Webhook
addRoute('POST', '/api/billing/webhook', async (req, res) => {
  const rawBody = await readBody(req);
  const signatureHeader = req.headers['x-paystack-signature'];

  if (!config.PAYSTACK_SECRET_KEY) {
    return json(res, { error: 'Webhook endpoint not configured' }, 503);
  }

  if (!signatureVerified(rawBody, signatureHeader)) {
    return json(res, { error: 'Invalid Paystack signature' }, 400);
  }

  try {
    const event = JSON.parse(rawBody);
    const eventType = event.event;
    const data = event.data || {};
    if (!eventType) return json(res, { error: 'Missing Paystack event type' }, 400);
    const eventId = `paystack:${crypto.createHash('sha256').update(rawBody).digest('hex')}`;

    if (webhookAlreadyProcessed(eventId)) {
      return json(res, { received: true, duplicate: true, message: 'Event already processed' });
    }

    if (!isPaystackConfigured() || data.domain !== paystackMode()) return json(res, { received: true, ignored: true });
    const code = data.subscription_code || data.subscription?.subscription_code;
    const outcome = await applyWebhookEvent(eventType, data, code);
    if (outcome?.ignored) return json(res, { received: true, ignored: true });
    db.run('INSERT OR IGNORE INTO processed_webhook_events (id, created_at) VALUES (?, ?)', [eventId, new Date().toISOString()]);

    return json(res, { received: true });
  } catch (err) {
    // Retry unknown/out-of-order associations; never permanently consume them.
    return json(res, { error: 'Payment event is pending verification. Please retry.' }, 503);
  }
}, null, false);
}
