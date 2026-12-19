// Adapted from mindfn/Hostlet-plugins remote-access @ 923fee1 (MIT, see LICENSE).
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

import { promisify } from 'node:util';
import { HttpError, readJson, writeDocuments } from './platform.js';

const derive = promisify(scrypt);

export function accessKey(home, file) {
  let current = readJson(file, undefined) ?? undefined;
  if (current !== undefined && (!/^[a-f0-9]{32}$/.test(current?.salt) || !/^[a-f0-9]{64}$/.test(current?.digest))) {
    throw new Error('远程接入口令文件格式错误');
  }
  let saving = false;
  return {
    enabled: () => !!current,
    async matchesKey(supplied) {
      const expected = current;
      if (!expected) return true;
      if (!supplied || supplied.length > 512) return false;
      const actual = await derive(supplied, Buffer.from(expected.salt, 'hex'), 32);
      return expected === current && timingSafeEqual(actual, Buffer.from(expected.digest, 'hex'));
    },
    async update(value) {
      if (saving) throw new HttpError(409, '接入口令正在保存');
      saving = true;
      try {
        if (value === undefined) {
          writeDocuments(home, [{ path: file, value: null }]);
          current = undefined;
        } else {
          if (!value.trim() || value.length > 512) throw new HttpError(400, '请填写不超过 512 个字符的接入口令');
          const salt = randomBytes(16);
          const digest = await derive(value, salt, 32);
          const next = { salt: salt.toString('hex'), digest: digest.toString('hex') };
          writeDocuments(home, [{ path: file, value: next, mode: 0o600 }]);
          current = next;
        }
      } finally {
        saving = false;
      }
    },
  };
}
