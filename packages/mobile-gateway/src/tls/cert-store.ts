import { chmod, link, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { X509Certificate } from 'node:crypto';
import { join } from 'node:path';
import { certificateFingerprint, createSelfSignedCertificate } from './x509.js';

/**
 * Apple's TLS policy caps server certificate lifetimes at 825 days; staying inside it keeps the
 * certificate valid even if the app ever evaluates it with the system policy on top of pinning.
 * A replaced certificate changes the fingerprint, so paired phones must pair again.
 */
export const CERT_VALID_DAYS = 825;
const RENEW_BEFORE_MS = 7 * 24 * 60 * 60 * 1000;
const FILE = 'gateway.pem';

export interface GatewayCertificate {
  readonly key: string;
  readonly cert: string;
  readonly fingerprint: string;
  readonly notAfter: number;
}

export interface CertificateNames {
  readonly hostname: string;
  readonly ipAddresses: readonly string[];
}

function parseBundle(text: string): GatewayCertificate | null {
  const key = text.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----\n?/)?.[0];
  const cert = text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----\n?/)?.[0];
  if (!key || !cert) return null;
  try {
    return { key, cert, fingerprint: certificateFingerprint(cert), notAfter: Date.parse(new X509Certificate(cert).validTo) };
  } catch {
    return null;
  }
}

async function readExisting(path: string): Promise<GatewayCertificate | null> {
  try {
    return parseBundle(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * One certificate per installation, created on first use and kept in the plugin data directory.
 * Key and certificate live in one 0600 file so they can never be read out of step, and the first
 * creation is an exclusive link: a settings call and the server starting at the same moment both
 * end up with the same certificate and therefore the same fingerprint.
 */
export async function ensureCertificate(
  dataPath: string,
  names: CertificateNames,
  now: number = Date.now(),
): Promise<GatewayCertificate> {
  const dir = join(dataPath, 'tls');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const path = join(dir, FILE);
  const existing = await readExisting(path);
  if (existing && existing.notAfter - now > RENEW_BEFORE_MS) return existing;

  const created = createSelfSignedCertificate({
    commonName: `${names.hostname} Cat Café mobile gateway`,
    dnsNames: [`${names.hostname}.local`, 'localhost'],
    ipAddresses: [...names.ipAddresses, '127.0.0.1'],
    notBefore: new Date(now - 60_000),
    validDays: CERT_VALID_DAYS,
  });
  const temp = join(dir, `${FILE}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  await writeFile(temp, created.keyPem + created.certPem, { mode: 0o600 });
  await chmod(temp, 0o600);
  try {
    if (existing) await rename(temp, path); // renewal of an expiring certificate
    else {
      try {
        await link(temp, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      await unlink(temp).catch(() => {});
    }
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
  const winner = await readExisting(path);
  if (!winner) throw new Error('certificate file unreadable after creation');
  return winner;
}
