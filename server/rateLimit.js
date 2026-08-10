// A tiny fixed-window rate limiter — no external dependency. Each middleware
// instance keeps its own per-IP counters, so different routes don't interfere.
//
// Set SC_DISABLE_RATE_LIMIT=1 to turn it into a no-op (used by the test suite,
// which fires many requests from a single address).
export function rateLimit({
  windowMs = 15 * 60 * 1000,
  max = 60,
  message = 'Too many requests, please slow down and try again shortly.',
} = {}) {
  const hits = new Map(); // ip -> { count, reset }

  return function rateLimitMiddleware(req, res, next) {
    if (process.env.SC_DISABLE_RATE_LIMIT === '1') return next();

    const now = Date.now();
    const key = req.ip || req.socket?.remoteAddress || 'unknown';

    let rec = hits.get(key);
    if (!rec || now > rec.reset) {
      rec = { count: 0, reset: now + windowMs };
      hits.set(key, rec);
    }
    rec.count += 1;

    // Occasionally drop expired buckets so the map can't grow without bound.
    if (hits.size > 5000) {
      for (const [k, v] of hits) if (now > v.reset) hits.delete(k);
    }

    const remaining = Math.max(0, max - rec.count);
    res.setHeader('X-RateLimit-Limit', max);
    res.setHeader('X-RateLimit-Remaining', remaining);

    if (rec.count > max) {
      res.setHeader('Retry-After', Math.ceil((rec.reset - now) / 1000));
      return res.status(429).json({ error: message });
    }
    next();
  };
}
