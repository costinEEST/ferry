// Values only the server needs. What it shares with the page is in public/constants.js.
/** Each sign-in gets a cookie with a name of its own, so a late answer to a sign-out can't remove a newer one. */
export const SESSION_PREFIX = '__Host-ferry-session-';
/** Up to version 1.1. No longer accepted, only cleared. */
export const OLD_SESSION_COOKIE = '__Host-ferry';
export const STATE_COOKIE = '__Host-ferry-state';
export const SESSION_SECONDS = 90 * 24 * 3600;
export const STATE_SECONDS = 600;

export const MAX_SEALED_PUSH = 2500;
/** How often a page from before an update may be made to reconnect. */
export const NUDGE_EVERY = 10_000;
/** Not one of the codes in CLOSE, so every version of the page connects again. */
export const RECONNECT = 1012;
/** A device that hasn't answered a keep-alive for this long counts as offline. */
export const STALE_AFTER = 90_000;

export const PUSH_TTL_SECONDS = 24 * 3600;
export const VAPID_SECONDS = 12 * 3600;
// Only real browser push services, so the Worker can't be used to call arbitrary addresses.
export const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^([\w-]+\.)*push\.services\.mozilla\.com$/,
  /^([\w-]+\.)*push\.apple\.com$/,
  /^([\w-]+\.)*notify\.windows\.com$/,
];
