// Values shared by the page, the service worker, the Worker and the tests. No imports and no side effects.

/** The same as in package.json. */
export const VERSION = '1.6.1';

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const DAY = 24 * 60 * MINUTE;

/* Files on offer */
export const OFFER_LIFETIME = DAY;
export const SWEEP_EVERY = MINUTE;
export const MAX_ITEMS = 100;
export const MAX_FILE_NAME = 200;
export const MAX_NOTIFIED_NAME = 120;
export const MAX_FILE_TYPE = 100;

/* Texts. They travel as small files with this mark. */
export const TEXT_KIND = 'text';
export const TEXT_NAME = 'Text.txt';
/** In bytes. A longer text is sent as an ordinary file. */
export const MAX_TEXT = 100_000;
/** In characters. Something longer that looks like a link stays plain text. */
export const MAX_LINK = 4000;
/** How much of a long text is shown before "Show all". */
export const PREVIEW_LENGTH = 700;
export const PREVIEW_LINES = 12;

/* Folders. Each is sent as one zip archive. */
/** Files and folders in one folder. Each takes about 25 kB of memory while the archive is made, however small it is:
    10,000 took 370 MB in Chrome, 50,000 took 1 GB, which is too much for a phone. */
export const MAX_FOLDER_FILES = 10_000;
/** Files that are compressed already, by the end of their name. They go into the archive as they are. */
export const PACKED_TYPES = new Set(
  (
    'jpg jpeg png gif webp avif heic heif jxl ' +
    'mp4 m4v mov webm mkv avi mpg mpeg 3gp ' +
    'mp3 m4a aac ogg oga opus flac wma ' +
    'zip gz tgz bz2 tbz xz txz zst br 7z rar lz4 cab ' +
    'docx xlsx pptx odt ods odp epub jar apk aab ipa dmg pkg msi crx woff woff2'
  ).split(' '),
);

/** Something in private storage could not be opened: try again after so many seconds, and go on
    with the last one. */
export const REOPEN_AFTER = [1, 3, 10, 30];

/** A worker that was just stopped can hold its file for a moment. So often its removal is tried, with this pause. */
export const REMOVE_TRIES = 50;
export const REMOVE_PAUSE = 100;

/** Signing out waits at most this long for what is just being stored. */
export const SETTLE_TIMEOUT = 3 * SECOND;

/* Devices */
export const MAX_DEVICES = 20;
export const MAX_DEVICE_NAME = 40;

/** Why the server closed a WebSocket for good. The page explains these instead of reconnecting. */
export const CLOSE = {
  otherTab: 4001,
  pairingReset: 4002,
  removed: 4003,
  tooManyDevices: 4004,
  accountChanged: 4005,
};

/* Connection to the hub */
/** The server closes the connection on a longer message. */
export const MAX_MESSAGE = 64 * 1024;
/** What a page understands. 1: a list of files is one message. 2: it can come in parts. 3: it answers a
    connection test. 4: it can compare a file it has sent with the copy that arrived. */
export const PROTOCOL = 4;
export const LISTS_IN_PARTS = 2;
export const ANSWERS_TESTS = 3;
export const CHECKS_FILES = 4;
/** A longer list of files is sent in parts. Encryption and base64 add about a third. */
export const MAX_OFFER_BYTES = 40 * 1024;
export const PING_EVERY = 20 * SECOND;
export const PONG_TIMEOUT = MINUTE;
export const WAKE_TIMEOUT = 4 * SECOND;
export const RETRY_MIN = SECOND;
export const RETRY_MAX = 30 * SECOND;

/* Transfers */
export const CHUNK = 64 * 1024;
/** How much is read at once, and hashed at once: a change here changes every fingerprint. */
export const BLOCK = 1024 * 1024;
export const WINDOW = 8 * 1024 * 1024;
export const CONNECT_TIMEOUT = 15 * SECOND;
export const STALL_TIMEOUT = 20 * SECOND;
export const LINGER = 1500;
/** How often the page asks the browser about the connection while something moves. */
export const LOOK_EVERY = SECOND;
/** How often a device that is busy comparing a file says so, to the other one and on the page. */
export const BUSY_EVERY = SECOND;
/* Testing a connection: a few small messages and nothing else. */
export const TEST_PINGS = 5;
/** After a test, on the device that asked. The one that answers allows a bit less, as its clock starts elsewhere. */
export const TEST_PAUSE = 5 * SECOND;
export const TEST_ANSWER_PAUSE = 3 * SECOND;
/** From start to end, whatever happens. */
export const TEST_TIMEOUT = 20 * SECOND;
// STUN only tells a device its own public address. Files never pass through it.
export const STUN_SERVERS = ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'];

/* Storage in the browser */
export const DEVICE_DB = 'ferry-device';
/** Open pages tell each other here which account is signed in. */
export const ACCOUNT_CHANNEL = 'ferry-account';
/** Held by the page that is changing this browser's one push subscription. */
export const PUSH_LOCK = 'ferry-push';
/** With the name of an archive: held by the page that is making it. */
export const ARCHIVE_LOCK = 'ferry-archive:';
export const PUSH_LOCK_TIMEOUT = 5 * SECOND;
export const ACCOUNT_DB_PREFIX = 'ferry-account-';
export const FOLDER_PREFIX = 'incoming-';
/** Version 1.0 kept everything here, whoever was signed in. */
export const LEGACY_DB = 'ferry';
export const LEGACY_FOLDER = 'incoming';
