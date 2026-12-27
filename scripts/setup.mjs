// Creates .dev.vars (local) and .prod.vars (for `npm run secrets`) with fresh keys. Never overwrites.

import { randomBytes, webcrypto } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';

for (const file of ['.dev.vars', '.prod.vars']) {
  if (existsSync(file)) {
    console.log(`${file} already exists, left as it is.`);
    continue;
  }
  const { privateKey } = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const jwk = await webcrypto.subtle.exportKey('jwk', privateKey);
  const pub = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url'),
  ]).toString('base64url');
  writeFileSync(
    file,
    [
      '# From your GitHub OAuth app. See README.',
      'GITHUB_CLIENT_ID=',
      'GITHUB_CLIENT_SECRET=',
      '',
      '# Generated. Changing SESSION_SECRET signs every device out.',
      `SESSION_SECRET=${randomBytes(32).toString('base64url')}`,
      `VAPID_PUBLIC_KEY=${pub}`,
      `VAPID_PRIVATE_KEY=${jwk.d}`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  console.log(`Created ${file}. Add your GitHub client ID and secret to it.`);
}
