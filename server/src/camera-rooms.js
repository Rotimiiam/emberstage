import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';

const TTL = 5 * 60 * 1000;
const ACTIVE_TTL = 60 * 1000;
const RENEW_WINDOW = 30 * 1000;
const GUEST_ORIGIN = 'https://live.emberstage.live';
const fingerprintPattern = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/;
const digest = value => crypto.createHash('sha256').update(value).digest();
const token = () => crypto.randomBytes(32).toString('base64url');
const DIAGNOSTIC_EVENTS = new Set(['ROOM_CREATED', 'CLAIMED', 'APPROVED', 'ACTIVE_GRANT_RENEWED',
  'OFFER_ACCEPTED', 'ANSWER_ACCEPTED', 'CANDIDATE_QUEUED', 'CANDIDATE_IGNORED', 'ROOM_REVOKED', 'REQUEST_REJECTED']);
const diagnosticRef = id => typeof id === 'string' && id.length > 0 && id.length <= 128
  ? digest(id).subarray(0, 6).toString('hex') : '000000000000';
function writeCameraDiagnostic(entry) {
  console.info(`camera_diag ref=${entry.ref} event=${entry.event} count=${entry.count}`+
    (entry.marker ? ` marker=${entry.marker}` : ''));
}
class CameraError extends Error {
  constructor(marker, status = 400) { super(marker); this.status = status; }
}
const fail = (marker, status) => { throw new CameraError(marker, status); };
// Guest media has no STUN/TURN path. Desk resolves browser UUID host names only
// on its selected interface and validates every numeric result against that link.
function guestCandidate(text) {
  if (typeof text !== 'string' || text.length > 2048 || !/^[\x21-\x7e]+(?: [\x21-\x7e]+)*$/.test(text)) fail('CAMERA_CANDIDATE_INVALID');
  const p = text.split(' ');
  const protocol = p[2]?.toLowerCase();
  const decimal = (s, max, allowZero = false) => /^\d+$/.test(s) && Number.isSafeInteger(Number(s)) && (allowZero || Number(s) > 0) && Number(s) <= max;
  const mdns = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.local$/;
  if (p.length < 8 || (p.length - 8) % 2 || !/^candidate:[a-zA-Z0-9+/]{1,32}$/.test(p[0]) ||
      p[1] !== '1' || !['udp', 'tcp'].includes(protocol) || !decimal(p[3], 0xffffffff) ||
      (!net.isIP(p[4]) && !mdns.test(p[4])) || p[4].includes('%') || !decimal(p[5], 65535) || p[6] !== 'typ' || p[7] !== 'host') fail('CAMERA_CANDIDATE_INVALID');
  const seen = new Set();
  for (let i = 8; i < p.length; i += 2) {
    if (seen.has(p[i])) fail('CAMERA_CANDIDATE_INVALID');
    if (p[i] === 'tcptype') {
      if (protocol !== 'tcp' || !['active', 'passive', 'so'].includes(p[i + 1])) fail('CAMERA_CANDIDATE_INVALID');
    } else if (!['generation', 'network-id', 'network-cost', 'ufrag'].includes(p[i]) ||
        (p[i] === 'ufrag' ? !/^[a-zA-Z0-9+/]{4,256}$/.test(p[i + 1]) : !decimal(p[i + 1], 0xffffffff, p[i] === 'generation'))) fail('CAMERA_CANDIDATE_INVALID');
    seen.add(p[i]);
  }
  if (protocol === 'tcp' && !seen.has('tcptype')) fail('CAMERA_CANDIDATE_INVALID');
  return protocol;
}
const equal = (value, expected) => typeof value === 'string' && value.length <= 256 && crypto.timingSafeEqual(digest(value), expected);
const LENS_LIMIT = 8192;
const uint32 = value => Number.isInteger(value) && value >= 1 && value <= 0xffffffff;
const lensId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(value);
function lensShape(value, keys) {
  if (value === null || typeof value !== 'object') fail('CAMERA_BODY_INVALID');
  if (Array.isArray(value)) fail('CAMERA_BODY_INVALID');
  if (Object.keys(value).length !== keys.length) fail('CAMERA_BODY_INVALID');
  if (keys.some(key => !Object.hasOwn(value, key))) fail('CAMERA_BODY_INVALID');
}
function lensLabel(label) {
  if (typeof label !== 'string') fail('CAMERA_BODY_INVALID');
  const bytes = Buffer.byteLength(label);
  if (bytes < 1 || bytes > 64) fail('CAMERA_BODY_INVALID');
  if (/[\u0000-\u001f\u007f]/u.test(label)) fail('CAMERA_BODY_INVALID');
  if (/[\ud800-\udfff]/u.test(label)) fail('CAMERA_BODY_INVALID');
  return label;
}
function lensCatalog(entries, actual) {
  if (!Array.isArray(entries)) fail('CAMERA_BODY_INVALID');
  if (entries.length < 1 || entries.length > 16) fail('CAMERA_BODY_INVALID');
  const ids = new Set();
  const cameras = entries.map(camera => {
    lensShape(camera, ['id', 'label']);
    if (!lensId(camera.id) || ids.has(camera.id)) fail('CAMERA_BODY_INVALID');
    ids.add(camera.id);
    return { id: camera.id, label: lensLabel(camera.label) };
  });
  if (!ids.has(actual)) fail('CAMERA_BODY_INVALID');
  return cameras;
}
function lensResult(result) {
  if (result === null) return null;
  lensShape(result, ['sequence', 'outcome']);
  if (!uint32(result.sequence)) fail('CAMERA_BODY_INVALID');
  if (!['applied', 'rejected'].includes(result.outcome)) fail('CAMERA_BODY_INVALID');
  return { sequence: result.sequence, outcome: result.outcome };
}
function lensReport(body) {
  lensShape(body, ['revision', 'cameras', 'actual', 'result']);
  if (!uint32(body.revision)) fail('CAMERA_BODY_INVALID');
  if (!lensId(body.actual)) fail('CAMERA_BODY_INVALID');
  const cameras = lensCatalog(body.cameras, body.actual);
  return { revision: body.revision, cameras, actual: body.actual };
}
const lensContent = lens => JSON.stringify({ cameras: lens.cameras, actual: lens.actual });
function lensRevisionPath(previous, next, selection, result) {
  if (!previous) return lensInitialReport(next, selection, result);
  if (next.revision === previous.revision) {
    if (lensContent(next) !== lensContent(previous)) fail('CAMERA_SIGNAL_REPLAY', 409);
    return 'same';
  }
  if (next.revision !== previous.revision + 1) fail('CAMERA_SIGNAL_REPLAY', 409);
  return 'next';
}
function lensInitialReport(next, selection, result) {
  if (next.revision !== 1) fail('CAMERA_SIGNAL_REPLAY', 409);
  if (result !== null || selection !== null) fail('CAMERA_SIGNAL_REPLAY', 409);
  return 'first';
}
function lensMatchingResult(room, next, result, revisionPath) {
  const previous = room.lens, selection = room.selection;
  if (selection.outcome !== null) {
    if (selection.outcome !== result.outcome || revisionPath !== 'same') fail('CAMERA_SIGNAL_REPLAY', 409);
    return selection; // O2 duplicate is a true no-write transition.
  }
  const expectedActual = result.outcome === 'applied' ? selection.target : previous.actual;
  if (next.actual !== expectedActual) fail('CAMERA_SIGNAL_REPLAY', 409);
  return { ...selection, outcome: result.outcome }; // O1 validated acknowledgement.
}
function lensResultTransition(room, next, result, revisionPath) {
  const selection = room.selection;
  if (result === null) return selection; // O0 never resolves a selection.
  if (!selection) fail('CAMERA_SIGNAL_REPLAY', 409);
  if (result.sequence > selection.sequence) fail('CAMERA_SIGNAL_REPLAY', 409);
  if (result.sequence < selection.sequence) return selection; // O3 is inert.
  return lensMatchingResult(room, next, result, revisionPath);
}
function lensReportTransition(room, body) {
  const next = lensReport(body), result = lensResult(body.result);
  const revisionPath = lensRevisionPath(room.lens, next, room.selection, result);
  const selection = lensResultTransition(room, next, result, revisionPath);
  return { lens: revisionPath === 'same' ? room.lens : next, selection };
}
function lensSelectionTransition(room, body) {
  lensShape(body, ['target']);
  if (!lensId(body.target)) fail('CAMERA_BODY_INVALID');
  if (!room.lens) fail('CAMERA_SIGNAL_ORDER', 409);
  if (!room.lens.cameras.some(camera => camera.id === body.target)) fail('CAMERA_SIGNAL_ORDER', 409);
  const previous = room.selection;
  if (previous?.outcome === null) {
    if (previous.target !== body.target) fail('CAMERA_SIGNAL_REPLAY', 409);
    return previous;
  }
  return nextLensSelection(previous, body.target);
}
function nextLensSelection(previous, target) {
  const sequence = (previous?.sequence ?? 0) + 1;
  if (!uint32(sequence)) fail('CAMERA_SIGNAL_REPLAY', 409);
  return { sequence, target, outcome: null };
}

// Deliberately volatile: restart invalidates every capability and generation.
export class CameraRooms {
  constructor({ now = Date.now, maxRooms = 128, diagnostic = () => {} } = {}) {
    this.now = now; this.maxRooms = Math.min(maxRooms, 128); this.rooms = new Map();
    this.guestClients = new Map(); this.prefixSalt = crypto.randomBytes(32);
    this.diagnostic = typeof diagnostic === 'function' ? diagnostic : () => {};
  }
  log(event, roomId, count = 1, marker = '') {
    if (!DIAGNOSTIC_EVENTS.has(event)) return;
    const safeCount = Number.isInteger(count) ? Math.max(1, Math.min(65535, count)) : 1;
    const safeMarker = typeof marker === 'string' && /^CAMERA_[A-Z0-9_]{1,48}$/.test(marker) ? marker : '';
    try { this.diagnostic({ ref: diagnosticRef(roomId), event, count: safeCount, marker: safeMarker }); }
    catch { /* diagnostic output must never change signaling behavior */ }
  }
  sweep() {
    for (const [id, room] of this.rooms) if (room.deadline <= this.now()) {
      if (room.guest) room.lens = room.selection = null;
      this.rooms.delete(id);
    }
    for (const [key, client] of this.guestClients) if (client.deadline <= this.now()) this.guestClients.delete(key);
  }
  guestLimit(req) {
    // The app accepts HTTPS forwarding only from loopback, and guest.sh's live
    // vhost overwrites X-Forwarded-For with nginx's $remote_addr. Trust exactly
    // one validated address only across that verified proxy boundary.
    const peer = req.socket?.remoteAddress;
    let ip = peer;
    if (['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)) {
      const forwarded = req.headers['x-forwarded-for'];
      if (typeof forwarded === 'string' && !forwarded.includes(',') && net.isIP(forwarded)) ip = forwarded;
    }
    if (typeof ip !== 'string' || !net.isIP(ip)) return;
    if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(ip)) ip = ip.slice(7);
    let prefix;
    if (net.isIP(ip) === 4) prefix = `v4:${ip.split('.').slice(0, 3).join('.')}`;
    else {
      const canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
      const [left, right] = canonical.split('::');
      const a = left ? left.split(':') : [], b = right ? right.split(':') : [];
      const parts = canonical.includes('::') ? [...a, ...Array(8 - a.length - b.length).fill('0'), ...b] : a;
      prefix = `v6:${parts.slice(0, 4).map(p => p.padStart(4, '0')).join(':')}`;
    }
    const key = crypto.createHmac('sha256', this.prefixSalt).update(prefix).digest('hex');
    const client = this.guestClients.get(key);
    if (client) {
      if (client.count >= 4) fail('CAMERA_RATE_LIMIT', 429);
      client.count++;
    } else {
      if (this.guestClients.size >= 128) fail('CAMERA_RATE_LIMIT', 429);
      this.guestClients.set(key, { count: 1, deadline: this.now() + TTL });
    }
  }
  createGuest(req) {
    this.sweep();
    if (this.rooms.size >= this.maxRooms) fail('CAMERA_CAPACITY', 429);
    this.guestLimit(req);
    const id = token(), operator = token(), publisher = token(), deadline = this.now() + TTL;
    this.rooms.set(id, { id, guest: true, operatorHash: digest(operator), capabilityHash: digest(publisher), deadline,
      active: false, phase: 'waiting', claim: null, offer: null, answer: null, lens: null, selection: null, embeddedCandidates: { device: 0, publisher: 0 }, ignoredCandidates: { device: 0, publisher: 0 }, candidates: { device: [], publisher: [] } });
    this.log('ROOM_CREATED', id);
    return { room: { id, join_url: `${GUEST_ORIGIN}/camera/join/${id}#capability=${publisher}`,
      expires_at: new Date(deadline).toISOString(), operator_capability: operator } };
  }
  create(device, origin) {
    this.sweep();
    if (this.rooms.size >= this.maxRooms) fail('CAMERA_CAPACITY', 429);
    // One generation per device. Never silently replace an approved connection.
    if ([...this.rooms.values()].some(r => r.deviceId === device.id && r.phase !== 'revoked')) fail('CAMERA_ROOM_EXISTS', 409);
    const id = token(), capability = token(), deadline = this.now() + TTL;
    this.rooms.set(id, { id, deviceId: device.id, workspaceId: device.workspace_id, capabilityHash: digest(capability), deadline,
      active: false, phase: 'waiting', claim: null, offer: null, answer: null, embeddedCandidates: { device: 0, publisher: 0 }, ignoredCandidates: { device: 0, publisher: 0 }, candidates: { device: [], publisher: [] } });
    this.log('ROOM_CREATED', id);
    return { room: { id, join_url: `${origin}/camera/join/${id}#capability=${capability}`, expires_at: new Date(deadline).toISOString(), capability } };
  }
  get(id) { this.sweep(); const room = this.rooms.get(id); if (!room || (room.guest && room.phase === 'revoked')) fail('CAMERA_ROOM_UNAVAILABLE', 404); return room; }
  live(room) { if (this.get(room.id) !== room) fail('CAMERA_ROOM_UNAVAILABLE', 404); }
  device(room, device) {
    this.live(room);
    if (room.guest || !device || device.id !== room.deviceId || device.workspace_id !== room.workspaceId || device.status !== 'active') fail('CAMERA_FORBIDDEN', 403);
  }
  operator(room, capability) {
    this.live(room);
    if (!room.guest || !equal(capability, room.operatorHash)) fail('CAMERA_UNAUTHORIZED', 401);
  }
  publisher(room, capability, claimId, pending = false) {
    this.live(room);
    if (!equal(capability, room.capabilityHash)) fail('CAMERA_UNAUTHORIZED', 401);
    if (room.phase === 'revoked') fail('CAMERA_REVOKED', 410);
    if (!pending && (!room.claim || !equal(claimId, room.claim.idHash))) fail('CAMERA_UNAUTHORIZED', 401);
  }
  claim(room, fingerprint) {
    this.live(room);
    if (room.phase !== 'waiting' || room.claim) fail('CAMERA_CLAIM_CONFLICT', 409);
    if (typeof fingerprint !== 'string' || !fingerprintPattern.test(fingerprint)) fail('CAMERA_FINGERPRINT_INVALID');
    const claimId = token();
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    room.claim = { id: claimId, idHash: digest(claimId), fingerprint, code };
    room.phase = 'pending';
    this.log('CLAIMED', room.id);
    return { claim_id: claimId, code, fingerprint };
  }
  approve(room, body) {
    this.live(room);
    if (room.phase !== 'pending' || !room.claim || body.claim_id !== room.claim.id || body.fingerprint !== room.claim.fingerprint) fail('CAMERA_APPROVAL_MISMATCH', 409);
    room.phase = 'approved'; this.log('APPROVED', room.id); return { ok: true };
  }
  renew(room) {
    this.live(room);
    if (!['approved', 'offered', 'answered'].includes(room.phase) || !room.claim ||
        !equal(room.claim.id, room.claim.idHash) || !fingerprintPattern.test(room.claim.fingerprint)) fail('CAMERA_NOT_APPROVED', 409);
    const now = this.now(), remaining = room.deadline - now;
    if (remaining <= 0) fail('CAMERA_ROOM_UNAVAILABLE', 404);
    if (!room.active && remaining > TTL) fail('CAMERA_NOT_APPROVED', 409);
    // First renewal converts the invite even when it has more than 30s left.
    // Later renewals never stack time or write while outside the renewal window.
    if (!room.active || remaining <= RENEW_WINDOW) {
      room.deadline = now + ACTIVE_TTL;
      room.active = true;
      this.log('ACTIVE_GRANT_RENEWED', room.id);
    }
    return { ok: true, expires_at: new Date(room.deadline).toISOString(), active: true };
  }
  signal(room, side, kind, body) {
    this.live(room);
    if (!['approved', 'offered', 'answered'].includes(room.phase)) fail('CAMERA_NOT_APPROVED', 409);
    if (kind === 'offer' || kind === 'answer') {
      if ((kind === 'offer' && side !== 'publisher') || (kind === 'answer' && side !== 'device')) fail('CAMERA_FORBIDDEN', 403);
      if (room[kind] !== null || (kind === 'answer' && !room.offer)) fail('CAMERA_SIGNAL_REPLAY', 409);
      if (typeof body.sdp !== 'string' || !body.sdp.length || Buffer.byteLength(body.sdp) > 32768) fail('CAMERA_SDP_INVALID', 413);
      const fingerprints = [...body.sdp.matchAll(/^a=fingerprint:([^\r\n]+)\r?$/gm)].map(m => m[1]);
      if (!fingerprints.length || fingerprints.some(f => !/^sha-256 (?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(f))) fail('CAMERA_SDP_FINGERPRINT_INVALID');
      if (kind === 'offer' && fingerprints.some(f => f !== `sha-256 ${room.claim.fingerprint}`)) fail('CAMERA_APPROVAL_MISMATCH', 409);
      let acceptedSdp = body.sdp;
      if (room.guest) {
        // Split on CR as well as LF: no alternate line ending may conceal ICE.
        if (body.sdp.includes('\0') || /\r(?!\n)/.test(body.sdp)) fail('CAMERA_SDP_INVALID');
        acceptedSdp = body.sdp.split('\n').filter(raw => {
          const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
          if (/^\s*a\s*=\s*candidate:/i.test(line)) {
            if (!line.startsWith('a=candidate:')) fail('CAMERA_CANDIDATE_INVALID');
            // TCP is unusable by this receiver, not permission to relay media.
            // Keep valid UDP lines byte-for-byte, including mDNS names.
            return guestCandidate(line.slice(2)) === 'udp';
          }
          return true;
        }).join('\n');
      }
      const embedded = [...body.sdp.matchAll(/^a=candidate:/gm)].length;
      if (embedded + room.candidates[side].length + room.ignoredCandidates[side] > 64) fail('CAMERA_CANDIDATE_LIMIT', 429);
      room.embeddedCandidates[side] = embedded;
      room[kind] = acceptedSdp; room.phase = kind === 'offer' ? 'offered' : 'answered';
      this.log(kind === 'offer' ? 'OFFER_ACCEPTED' : 'ANSWER_ACCEPTED', room.id, embedded);
    } else {
      const c = body.candidate;
      if (!room.offer) fail('CAMERA_SIGNAL_ORDER', 409);
      if (!c || typeof c !== 'object' || typeof c.candidate !== 'string' || Buffer.byteLength(c.candidate) > 2048 ||
          !(c.sdpMid === null || (typeof c.sdpMid === 'string' && c.sdpMid.length <= 64)) ||
          !(c.sdpMLineIndex === null || (Number.isInteger(c.sdpMLineIndex) && c.sdpMLineIndex >= 0 && c.sdpMLineIndex <= 32))) fail('CAMERA_CANDIDATE_INVALID');
      if (room.candidates[side].length + room.embeddedCandidates[side] + room.ignoredCandidates[side] >= 64) fail('CAMERA_CANDIDATE_LIMIT', 429);
      if (room.guest && guestCandidate(c.candidate) === 'tcp') {
        room.ignoredCandidates[side]++;
        this.log('CANDIDATE_IGNORED', room.id, room.ignoredCandidates[side]);
      } else {
        room.candidates[side].push({ candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex });
        this.log('CANDIDATE_QUEUED', room.id, room.candidates[side].length);
      }
    }
    return { ok: true };
  }
  candidates(room, side, from) {
    this.live(room);
    if (!['approved', 'offered', 'answered'].includes(room.phase)) fail('CAMERA_NOT_APPROVED', 409);
    if (!/^(?:0|[1-9][0-9]?)$/.test(from) || Number(from) > 64) fail('CAMERA_CURSOR_INVALID');
    const queue = room.candidates[side === 'device' ? 'publisher' : 'device'];
    if (Number(from) > queue.length) fail('CAMERA_CURSOR_INVALID');
    return { candidates: queue.slice(Number(from)), next: queue.length };
  }
  status(room, side) {
    this.live(room);
    return { phase: room.phase, expires_at: new Date(room.deadline).toISOString(),
      ...(room.active && room.phase !== 'revoked' ? { active: true } : {}),
      ...(side === 'device' && room.claim && room.phase !== 'revoked' ? { claim_id: room.claim.id, code: room.claim.code, fingerprint: room.claim.fingerprint } : {}) };
  }
  lensReady(room) {
    this.live(room);
    if (!room.guest) fail('CAMERA_FORBIDDEN', 403);
    if (!room.active || room.phase !== 'answered') fail('CAMERA_NOT_APPROVED', 409);
    if (!room.offer || !room.answer) fail('CAMERA_NOT_APPROVED', 409);
    this.lensClaimReady(room);
  }
  lensClaimReady(room) {
    if (!room.claim) fail('CAMERA_NOT_APPROVED', 409);
    if (!equal(room.claim.id, room.claim.idHash)) fail('CAMERA_NOT_APPROVED', 409);
    if (!fingerprintPattern.test(room.claim.fingerprint)) fail('CAMERA_NOT_APPROVED', 409);
  }
  lensState(room) {
    this.lensReady(room);
    return { reported: room.lens !== null, revision: room.lens?.revision ?? 0,
      cameras: room.lens?.cameras.map(camera => ({ ...camera })) ?? [], actual: room.lens?.actual ?? null,
      selection: room.selection ? { ...room.selection } : null };
  }
  reportLens(room, body) {
    this.lensReady(room);
    // Pure validation computes both slots against pre-mutation state.
    const transition = lensReportTransition(room, body);
    if (transition.lens !== room.lens || transition.selection !== room.selection) {
      Object.assign(room, transition); // One synchronous commit, no validation after it.
    }
    return { ok: true };
  }
  selectLens(room, body) {
    this.lensReady(room);
    const selection = lensSelectionTransition(room, body);
    if (selection !== room.selection) room.selection = selection;
    return { ok: true };
  }
  revoke(room) { this.live(room); room.phase = 'revoked'; room.claim = null; room.offer = room.answer = null; if (room.guest) room.lens = room.selection = null; room.candidates = { device: [], publisher: [] }; this.log('ROOM_REVOKED', room.id); return { ok: true }; }
}

export function cameraPath(pathname) { return pathname === '/api/device/camera-rooms' || pathname.startsWith('/api/camera/') || pathname.startsWith('/camera/'); }

export function guestCameraSecurity(req, navigation = false) {
  cameraSecurity(req, GUEST_ORIGIN, navigation, GUEST_ORIGIN);
  const sameOriginRead = req.method === 'GET' && req.headers.origin === undefined && req.headers['sec-fetch-site'] === 'same-origin';
  if (!navigation && req.headers.origin !== GUEST_ORIGIN && !sameOriginRead) fail('CAMERA_ORIGIN_DENIED', 403);
  return GUEST_ORIGIN;
}

export function guestCreateSecurity(req) {
  const origin = guestCameraSecurity(req);
  if (req.headers.cookie !== undefined || req.headers.authorization !== undefined) fail('CAMERA_UNAUTHORIZED', 401);
  return origin;
}

// Only trust TLS forwarding from a local TLS terminator, never arbitrary clients.
export function cameraSecurity(req, appBaseUrl, navigation = false, deviceOrigin = appBaseUrl) {
  let url;
  try { url = new URL(appBaseUrl); } catch { fail('CAMERA_HTTPS_REQUIRED', 503); }
  let device;
  try { device = new URL(deviceOrigin); } catch { fail('CAMERA_HTTPS_REQUIRED', 503); }
  if (device.protocol !== 'https:' || device.username || device.password || device.pathname !== '/' || device.search || device.hash) fail('CAMERA_HTTPS_REQUIRED', 503);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) fail('CAMERA_HTTPS_REQUIRED', 503);
  const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress);
  if (req.headers.host !== url.host || !(req.socket?.encrypted || (local && req.headers['x-forwarded-proto'] === 'https'))) fail('CAMERA_HTTPS_REQUIRED', 403);
  const origin = req.headers.origin;
  const allowed = new Set([url.origin, device.origin]);
  if (origin !== undefined && !allowed.has(origin)) fail('CAMERA_ORIGIN_DENIED', 403);
  if (!navigation && !allowed.has(origin) && !(req.method === 'GET' && req.headers['sec-fetch-site'] === 'same-origin')) fail('CAMERA_ORIGIN_DENIED', 403);
  return url.origin;
}

export function cameraError(res, error, json) {
  return json(res, { error: error instanceof CameraError ? error.message : 'CAMERA_INTERNAL_FAILURE' }, error instanceof CameraError ? error.status : 500, { 'Cache-Control': 'no-store' });
}

function authorizeLensRequest(store, room, req, guestOperator) {
  const capability = /^Bearer ([^\s]+)$/.exec(req.headers.authorization || '')?.[1];
  if (guestOperator) store.operator(room, capability);
  else store.publisher(room, capability, req.headers['x-camera-claim']);
  store.lensReady(room);
}
async function readLensBody(req) {
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    if (size > LENS_LIMIT) fail('CAMERA_BODY_LIMIT', 413);
    chunks.push(Buffer.from(chunk));
  }
  let body;
  try {
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
    body = JSON.parse(raw || '{}');
  } catch { fail('CAMERA_BODY_INVALID'); }
  if (body === null || typeof body !== 'object') fail('CAMERA_BODY_INVALID');
  if (Array.isArray(body)) fail('CAMERA_BODY_INVALID');
  return body;
}
function lensResponse(store, room, request) {
  let data, status = 200;
  if (request.action === 'lens-selection') {
    data = store.selectLens(room, request.body); status = 202;
  } else if (request.method === 'GET') data = store.lensState(room);
  else data = store.reportLens(room, request.body);
  if (Buffer.byteLength(JSON.stringify(data)) > LENS_LIMIT) fail('CAMERA_BODY_LIMIT', 413);
  return { data, status };
}

export function installCameraRoutes({ addRoute, authAndAuthorize, json, config, deviceActive, store }) {
  store = store || new CameraRooms({ diagnostic: writeCameraDiagnostic });
  const page = fs.readFileSync(new URL('../public/camera.html', import.meta.url), 'utf8');
  const logo = fs.readFileSync(new URL('../../assets/brand/emberstage-logo.svg', import.meta.url));
  const font = fs.readFileSync(new URL('../public/camera-inter.ttf', import.meta.url));
  const fontLicense = fs.readFileSync(new URL('../public/camera-inter-license.txt', import.meta.url), 'utf8');
  const style = page.match(/<style>([\s\S]*?)<\/style>/)?.[1];
  if (!style) throw new Error('CAMERA_STYLE_MISSING');
  const styleSource = `'sha256-${crypto.createHash('sha256').update(style).digest('base64')}'`;
  const wrap = (side, action, navigation = false) => async (req, res) => {
    let diagnosticRoom = req.params.id || null;
    try {
      if (process.env.CAMERA_ROOMS_ENABLED !== 'true') fail('CAMERA_DISABLED', 503);
      const room = req.params.id ? store.get(req.params.id) : undefined;
      const lens = ['lens-state', 'lens-selection'].includes(action);
      if (lens && !room?.guest) fail('CAMERA_FORBIDDEN', 403);
      if (room) diagnosticRoom = room.id;
      const guestStatic = ['script', 'logo', 'font', 'font-license'].includes(action) && req.headers.host === new URL(GUEST_ORIGIN).host;
      const origin = action === 'guest-create' ? guestCreateSecurity(req) : room?.guest || guestStatic ? guestCameraSecurity(req, navigation)
        : cameraSecurity(req, config.CAMERA_PUBLIC_ORIGIN, navigation, config.APP_BASE_URL);
      let device, guestOperator = false;
      if (room?.guest && side !== 'public') {
        const capability = /^Bearer ([^\s]+)$/.exec(req.headers.authorization || '')?.[1];
        guestOperator = equal(capability, room.operatorHash);
        if (guestOperator) {
          if (side === 'publisher') fail('CAMERA_FORBIDDEN', 403);
          store.operator(room, capability);
        } else {
          if (side === 'device' || action === 'status') fail('CAMERA_UNAUTHORIZED', 401);
          store.publisher(room, capability, req.headers['x-camera-claim'], action === 'claim');
        }
      } else if (side === 'device' || (side === 'both' && !req.headers['x-camera-claim'])) {
        // Explicit bearer-only admission: cookies cannot fall back to operator authority.
        if (!/^Bearer [^\s]+$/.test(req.headers.authorization || '')) fail('CAMERA_UNAUTHORIZED', 401);
        const ctx = authAndAuthorize(req, res, { authRequired: true, authKind: 'device', rolesAllowed: ['operator'] });
        if (!ctx) return;
        if (ctx.type !== 'device' || ctx.device.status !== 'active') fail('CAMERA_FORBIDDEN', 403);
        device = ctx.device;
      }
      if (req.params.id) {
        if (!room.guest && !deviceActive(room.deviceId, room.workspaceId)) fail('CAMERA_ROOM_UNAVAILABLE', 404);
        if (device) store.device(room, device);
        else if (!room.guest && side !== 'public') {
          const match = /^Bearer ([^\s]+)$/.exec(req.headers.authorization || '');
          store.publisher(room, match?.[1], req.headers['x-camera-claim'], action === 'claim');
        }
      }
      if (lens) authorizeLensRequest(store, room, req, guestOperator);
      let body = {};
      if (lens && req.method === 'POST') body = await readLensBody(req);
      else if (req.method === 'POST') {
        let size = 0; const chunks = [];
        for await (const chunk of req) { size += Buffer.byteLength(chunk); if (size > 48 * 1024) fail('CAMERA_BODY_LIMIT', 413); chunks.push(Buffer.from(chunk)); }
        const raw = Buffer.concat(chunks).toString();
        if (['guest-create', 'renew'].includes(action) && !raw.trim()) fail('CAMERA_BODY_INVALID');
        try { body = JSON.parse(raw || '{}'); } catch { fail('CAMERA_BODY_INVALID'); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) fail('CAMERA_BODY_INVALID');
        if (['guest-create', 'renew'].includes(action) && Object.keys(body).length) fail('CAMERA_BODY_INVALID');
      }
      // Body reads yield: expiry, device revocation and bearer expiry must be
      // checked again immediately before synchronous state changes.
      if (room) {
        store.live(room);
        if (!room.guest && !deviceActive(room.deviceId, room.workspaceId)) fail('CAMERA_ROOM_UNAVAILABLE', 404);
      }
      if (device && req.method === 'POST') {
        const fresh = authAndAuthorize(req, res, { authRequired: true, authKind: 'device', rolesAllowed: ['operator'] });
        if (!fresh) return;
        if (fresh.type !== 'device' || fresh.device.status !== 'active') fail('CAMERA_FORBIDDEN', 403);
        device = fresh.device;
        if (room) store.device(room, device);
      }
      if (lens) {
        authorizeLensRequest(store, room, req, guestOperator);
        const { data, status } = lensResponse(store, room, { action, method: req.method, body });
        return json(res, data, status, { 'Cache-Control': 'no-store' });
      }
      const actor = device || guestOperator ? 'device' : 'publisher';
      if (action === 'guest-create') return json(res, store.createGuest(req), 200, { 'Cache-Control': 'no-store' });
      if (action === 'create') return json(res, store.create(device, origin), 200, { 'Cache-Control': 'no-store' });
      if (action === 'script') fail('CAMERA_WEB_RETIRED', 410);
      if (['page', 'logo', 'font', 'font-license'].includes(action)) {
        if (room?.phase === 'revoked') fail('CAMERA_REVOKED', 410);
        const types = { page: 'text/html; charset=utf-8', logo: 'image/svg+xml', font: 'font/ttf', 'font-license': 'text/plain; charset=utf-8' };
        res.writeHead(200, { 'Content-Type': types[action],
          'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff',
          'Permissions-Policy': 'camera=(), microphone=()', 'Content-Security-Policy': `default-src 'none'; script-src 'none'; style-src ${styleSource}; font-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'` });
        return res.end(action === 'page' ? page : action === 'logo' ? logo : action === 'font' ? font : fontLicense);
      }
      let data, status = 200;
      if (action === 'claim') data = store.claim(room, body.fingerprint);
      else if (action === 'approve') data = store.approve(room, body);
      else if (action === 'renew') data = store.renew(room);
      else if (action === 'revoke') data = store.revoke(room);
      else if (action === 'status') data = store.status(room, actor);
      else if (action === 'candidates') data = store.candidates(room, actor, new URL(req.url, origin).searchParams.get('from') ?? '0');
      else if (req.method === 'GET') {
        if (!['approved', 'offered', 'answered'].includes(room.phase)) fail('CAMERA_NOT_APPROVED', 409);
        data = { sdp: room[action] };
      } else { data = store.signal(room, actor, action, body); status = 202; }
      return json(res, data, status, { 'Cache-Control': 'no-store' });
    } catch (error) {
      store.log('REQUEST_REJECTED', diagnosticRoom, 0,
        error instanceof CameraError ? error.message : 'CAMERA_INTERNAL_FAILURE');
      return cameraError(res, error, json);
    }
  };
  // Custom wrappers use the existing device validator and disallow cookie auth.
  // Feature flag is the explicit authorization gate for the new device allowlist.
  const route = (method, path, side, action, nav = false) => addRoute(method, path, wrap(side, action, nav), null, false);
  route('POST', '/api/device/camera-rooms', 'device', 'create');
  route('POST', '/api/camera/guest-rooms', 'public', 'guest-create');
  route('GET', '/api/camera/rooms/:id/lens-state', 'both', 'lens-state');
  route('POST', '/api/camera/rooms/:id/lens-state', 'publisher', 'lens-state');
  route('POST', '/api/camera/rooms/:id/lens-selection', 'device', 'lens-selection');
  route('GET', '/camera/join/:id', 'public', 'page', true);
  route('GET', '/camera/camera.js', 'public', 'script', true);
  route('GET', '/camera/brand.svg', 'public', 'logo', true);
  route('GET', '/camera/inter.ttf', 'public', 'font', true);
  route('GET', '/camera/inter-license.txt', 'public', 'font-license', true);
  for (const [method, action, side] of [['POST','claim','publisher'], ['POST','approve','device'], ['POST','offer','publisher'],
    ['GET','offer','device'], ['POST','answer','device'], ['GET','answer','publisher'], ['POST','candidate','both'],
    ['GET','candidates','both'], ['POST','renew','device'], ['POST','revoke','device'], ['GET','status','both']]) route(method, `/api/camera/rooms/:id/${action}`, side, action);
  return store;
}
