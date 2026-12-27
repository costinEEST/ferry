/** A token bucket for each key: `burst` at once, then `perSecond`. Returns false when there is nothing left.
    `buckets` is a Map kept by the caller. */
export function take(buckets, key, { burst, perSecond }, now = Date.now()) {
  const bucket = buckets.get(key) ?? { left: burst, at: now };
  bucket.left = Math.min(burst, bucket.left + (Math.max(0, now - bucket.at) / 1000) * perSecond);
  bucket.at = now;
  // Kept in order of use, so the ones at the front are the ones to forget.
  buckets.delete(key);
  buckets.set(key, bucket);
  if (buckets.size > MAX_BUCKETS) buckets.delete(buckets.keys().next().value);
  if (bucket.left < 1) return false;
  bucket.left--;
  return true;
}
const MAX_BUCKETS = 100;
