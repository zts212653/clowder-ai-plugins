import { CollectiveServiceError } from './errors.js';

const windowMs = 60_000;

export class HumanAuthRateLimit {
  private windowEndsAt = 0;
  private used = 0;
  private readonly attempts = new Map<string, number>();

  admit(operation: 'setup' | 'redeem' | 'login', source: string, identity: string, now: number): void {
    if (now >= this.windowEndsAt) {
      this.windowEndsAt = now + windowMs;
      this.used = 0;
      this.attempts.clear();
    }
    const sourceKey = `${operation}:ip:${source}`;
    const identityKey = `${operation}:identity:${identity}`;
    const fromSource = this.attempts.get(sourceKey) ?? 0;
    const forIdentity = this.attempts.get(identityKey) ?? 0;
    if (this.used >= 96 || fromSource >= 32 || forIdentity >= 8)
      throw new CollectiveServiceError('AUTH_RATE_LIMITED', 'Too many authentication attempts. Try again in a minute.', 429);
    this.used++;
    this.attempts.set(sourceKey, fromSource + 1);
    this.attempts.set(identityKey, forIdentity + 1);
  }
}
