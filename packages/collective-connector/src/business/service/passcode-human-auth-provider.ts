import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { CollectiveServiceError } from './errors.js';
import type { ExternalHumanIdentity } from './human-auth-provider.js';
import type { PasscodeVerifier } from './human-auth-state.js';
import { HumanAuthRateLimit } from './human-auth-rate-limit.js';

const deriveKey = promisify(scrypt);
const keyLength = 32;
const dummySalt = randomBytes(16);

export class PasscodeHumanAuthProvider extends HumanAuthRateLimit {
  readonly id = 'passcode' as const;

  handle(value: string): string {
    const handle = value.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{2,47}$/u.test(handle))
      throw new CollectiveServiceError('AUTH_HANDLE_INVALID', 'Use 3 to 48 letters, numbers, underscores or hyphens', 400);
    return handle;
  }

  identity(handle: string, displayName: string): ExternalHumanIdentity {
    return { providerSubject: handle, handle, displayName };
  }

  async enroll(passcode: string): Promise<PasscodeVerifier> {
    this.validatePasscode(passcode);
    const salt = randomBytes(16);
    const digest = (await deriveKey(passcode, salt, keyLength)) as Buffer;
    return { salt: salt.toString('hex'), digest: digest.toString('hex') };
  }

  async matches(passcode: string, verifier?: PasscodeVerifier): Promise<boolean> {
    this.validatePasscode(passcode);
    const salt = verifier ? Buffer.from(verifier.salt, 'hex') : dummySalt;
    const digest = verifier ? Buffer.from(verifier.digest, 'hex') : Buffer.alloc(keyLength);
    const attempted = (await deriveKey(passcode, salt, keyLength)) as Buffer;
    return timingSafeEqual(attempted, digest) && verifier !== undefined;
  }

  private validatePasscode(passcode: string): void {
    const size = Buffer.byteLength(passcode, 'utf8');
    if (size < 12 || size > 256)
      throw new CollectiveServiceError('AUTH_PASSCODE_INVALID', 'Passcode must contain 12 to 256 UTF-8 bytes', 400);
  }
}
