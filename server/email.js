// Email validation: a format check plus a DNS check that the domain can
// actually receive mail. This catches typos ("gmial.com") and made-up domains
// that a regex alone would happily accept.
//
// The DNS lookup fails OPEN — a transient network/resolver hiccup allows the
// signup rather than blocking a legitimate user. Set SC_DISABLE_EMAIL_DNS=1 to
// skip it entirely (used by the test suite so it never depends on the network).
import dns from 'node:dns/promises';

// Pragmatic format check: one @, something before it, and a dotted domain after.
const FORMAT = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidEmailFormat(email) {
  return typeof email === 'string' && email.length <= 254 && FORMAT.test(email);
}

const NO_DOMAIN = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN']);

// Resolve the domain's mail servers (MX), falling back to a plain host (A)
// record, which is a valid mail destination per RFC 5321. `resolver` is
// injectable so it can be tested without touching the network.
export async function emailDomainDeliverable(email, resolver = dns) {
  if (process.env.SC_DISABLE_EMAIL_DNS === '1') return true;

  const domain = String(email).split('@')[1];
  if (!domain) return false;

  try {
    const mx = await resolver.resolveMx(domain);
    if (Array.isArray(mx) && mx.length) return true;
  } catch (err) {
    // Only a "no such domain / no such record" answer is meaningful here;
    // anything else (timeout, resolver down) should fail open below.
    if (!NO_DOMAIN.has(err?.code)) return true;
  }

  try {
    const a = await resolver.resolve(domain); // A records
    return Array.isArray(a) && a.length > 0;
  } catch (err) {
    if (NO_DOMAIN.has(err?.code)) return false;
    return true; // network/resolver error → fail open
  }
}
