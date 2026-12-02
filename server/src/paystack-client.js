// Paystack transport: endpoint calls, plan verification and payment-shape checks.
import { config } from './config.js';
import { isPaystackConfigured, paystackMode } from './entitlements.js';

const PRO_AMOUNT = 300000;

export function paymentPlanCode(data) {
  return (typeof data.plan === 'string' ? data.plan : data.plan?.plan_code) || data.plan_object?.plan_code || null;
}

export function safePaystackUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      ['paystack.com', 'paystack.co'].some(host => url.hostname === host || url.hostname.endsWith(`.${host}`));
  } catch { return false; }
}

export async function paystackRequest(endpoint, body) {
  let response;
  let result;
  try {
    response = await fetch(`https://api.paystack.co${endpoint}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${config.PAYSTACK_SECRET_KEY}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10000),
      redirect: 'error'
    });
    result = await response.json();
  } catch { throw new Error('Payment provider unavailable. Please retry verification shortly.'); }
  if (!response.ok || result.status !== true || !result.data) {
    const error = new Error('Payment provider could not complete this request.');
    // Only a definite rejection of initialization permits a new checkout.
    error.definiteRejection = response.status >= 400 && response.status < 500;
    throw error;
  }
  return result.data;
}

function checkoutOriginIsSafe(origin, localTest) {
  const httpsOk = localTest || origin.protocol === 'https:';
  return httpsOk && !origin.username && !origin.password && !origin.search && !origin.hash && origin.pathname === '/';
}

function planMatches(plan) {
  return plan.plan_code === config.PAYSTACK_PLAN_CODE &&
    plan.amount === PRO_AMOUNT &&
    plan.currency === 'NGN' &&
    plan.interval === 'monthly' &&
    plan.domain === paystackMode();
}

export async function verifyPaystackPlan() {
  if (!isPaystackConfigured()) throw new Error('Paystack NGN billing is not configured.');
  let origin;
  try { origin = new URL(config.APP_BASE_URL); } catch { throw new Error('Checkout callback origin is not configured.'); }
  const localTest = paystackMode() === 'test' && origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
  if (!checkoutOriginIsSafe(origin, localTest)) {
    throw new Error('Checkout requires an HTTPS app origin (loopback HTTP is allowed with test keys).');
  }
  const plan = await paystackRequest(`/plan/${encodeURIComponent(config.PAYSTACK_PLAN_CODE)}`);
  if (!planMatches(plan)) {
    throw new Error('Paystack plan must be NGN 3,000 monthly in the configured payment mode.');
  }
}

function paymentFieldsMatch(data, reference) {
  return data.reference === reference &&
    data.status === 'success' &&
    data.domain === paystackMode() &&
    data.amount === PRO_AMOUNT &&
    data.currency === 'NGN' &&
    paymentPlanCode(data) === config.PAYSTACK_PLAN_CODE;
}

function customerFieldsMatch(data) {
  return /^CUS_[a-zA-Z0-9]+$/.test(data.customer?.customer_code || '') &&
    /^\d+$/.test(String(data.id || ''));
}

function paidAtIsPlausible(paidAt) {
  return Number.isFinite(paidAt) && paidAt <= Date.now() + 60000;
}

export function validatePaidTransaction(data, reference) {
  const paidAt = Date.parse(data.paid_at);
  if (!paymentFieldsMatch(data, reference) || !customerFieldsMatch(data) || !paidAtIsPlausible(paidAt)) {
    throw new Error('Verification failed: Payment details mismatch.');
  }
}
