// Adapted from mindfn/Hostlet-plugins remote-access @ 923fee1 (MIT, see LICENSE).
import { createHash, randomBytes } from 'node:crypto';

import { HttpError, newId, readJson, writeDocuments } from './platform.js';
import { renderSVG } from './vendor/uqr.mjs';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_AGE = 90 * 24 * 60 * 60;
const digest = (input) => createHash('sha256').update(input).digest();

export function openDevices(home, file, changed, disconnect) {
  let pending;
  let devices = readJson(file, []);
  if (
    !Array.isArray(devices) ||
    !devices.every(
      (d) =>
        d &&
        typeof d.id === 'string' &&
        typeof d.name === 'string' &&
        typeof d.origin === 'string' &&
        Number.isFinite(d.lastSeenAt) &&
        /^[a-f0-9]{64}$/.test(d.hash),
    )
  ) {
    throw new Error('设备数据格式错误');
  }
  let dirty = false;
  const alive = (device) => Date.now() - device.lastSeenAt < MAX_AGE * 1000;
  function save(next) {
    writeDocuments(home, [{ path: file, value: next, mode: 0o600 }]);
    devices = next;
    dirty = false;
  }
  function cancel(paired) {
    if (!pending) return;
    const { id } = pending;
    pending = undefined;
    changed(id, paired);
  }
  function flush() {
    if (pending && Date.now() >= pending.expiresAt) cancel();
    const expired = devices.filter((device) => !alive(device));
    for (const device of expired) disconnect(device.id);
    if (dirty || expired.length) save(devices.filter((device) => !expired.includes(device)));
    if (expired.length) changed();
  }
  return {
    flush,
    cancel,
    remaining: () => pending?.remaining,
    pendingId() {
      if (pending && Date.now() >= pending.expiresAt) cancel();
      return pending?.id;
    },
    list: () => devices.filter(alive).map(({ hash, clientId, ...item }) => item),
    start(origin) {
      const code = Array.from(randomBytes(8), (byte) => ALPHABET[byte & 31]).join('');
      const expiresAt = Date.now() + 5 * 60_000;
      const url = origin + '/pair';
      const qr = 'data:image/svg+xml,' + encodeURIComponent(renderSVG(url, { border: 4 }));
      cancel();
      pending = { id: newId('pair'), code, origin, expiresAt, remaining: 5 };
      return { id: pending.id, code, url, expiresAt, qr };
    },
    async pair(origin, code, name, verify, clientId) {
      const attempt = pending;
      if (!attempt || attempt.origin !== origin || Date.now() >= attempt.expiresAt) return;

      if (attempt.verifying) return;
      attempt.verifying = true;
      let valid;
      try {
        valid = code.trim().toUpperCase() === attempt.code && (await verify());
      } finally {
        attempt.verifying = false;
      }
      const now = Date.now();
      // A new code, a settings change or another redemption may have intervened during scrypt.
      if (attempt !== pending || now >= attempt.expiresAt) return;
      if (!valid) {
        if (--attempt.remaining === 0) cancel();
        return;
      }
      const token = randomBytes(32).toString('base64url');
      const id = newId('device');
      // Re-pairing from the same browser/PWA replaces its previous device record on this origin.
      const replaced = clientId ? devices.filter((d) => d.origin === origin && d.clientId === clientId) : [];
      const device = {
        id,
        name: name.trim().slice(0, 80) || 'Browser',
        createdAt: now,
        lastSeenAt: now,
        origin,
        hash: digest(token).toString('hex'),
        ...(clientId ? { clientId } : {}),
      };
      save([...devices.filter((d) => !replaced.includes(d)), device]);
      for (const old of replaced) disconnect(old.id);
      cancel(id);
      return { id, credential: id + '.' + token };
    },
    async authenticate(origin, credential, verifyKey) {
      const parts = /^([a-z0-9_-]+)\.([\w-]{43})$/i.exec(credential);
      if (!parts) return;
      const device = devices.find((d) => d.id === parts[1] && d.origin === origin);
      if (!device || !alive(device) || digest(parts[2]).toString('hex') !== device.hash) return;
      // Only a valid device may start scrypt. It can be revoked or expire while the key is checked.
      if (verifyKey && (!(await verifyKey()) || !devices.includes(device) || !alive(device))) return;
      device.lastSeenAt = Date.now();
      dirty = true;
      return device.id;
    },
    revoke(id) {
      const next = devices.filter((device) => device.id !== id);
      if (next.length === devices.length) throw new HttpError(404, '设备不存在或已吊销');
      save(next);
      disconnect(id);
      changed();
    },
  };
}

// Browsers drop a Secure cookie on plain HTTP, so a LAN origin gets one without it.
export function renewCookie(res, credential, secure) {
  res.setHeader(
    'set-cookie',
    'clowder_remote=' +
      credential +
      '; HttpOnly; SameSite=Strict;' +
      (secure ? ' Secure;' : '') +
      ' Path=/; Max-Age=' +
      MAX_AGE,
  );
}
