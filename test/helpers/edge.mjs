// Stands between the browser and the server, like Cloudflare's network. It can give out an older version, or single
// old files for a while, as it happens just after a deploy.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';

const TYPES = { html: 'text/html', js: 'text/javascript', css: 'text/css', webmanifest: 'application/manifest+json' };
const etagOf = (body) => `"${createHash('md5').update(body).digest('hex')}"`;

export async function startEdge(server, oldFiles) {
  const { port } = new URL(server.base);
  const edge = {
    isOld: false, // the whole site is the older version
    stale: {}, // path -> { body, times, etag, type }: old files next to the current ones
    held: {}, // path -> what hold() gave
    isDown: false,
    visits: 0,
  };
  /** No answer for this path until `release()`. `asked` is there once someone asks. */
  edge.hold = (path) => {
    const held = {};
    held.asked = new Promise((resolve) => {
      held.isAsked = resolve;
    });
    held.untilReleased = new Promise((resolve) => {
      held.release = () => {
        delete edge.held[path];
        resolve();
      };
    });
    edge.held[path] = held;
    return held;
  };
  const sockets = new Set();
  const proxy = createServer(async (q, r) => {
    const { pathname } = new URL(q.url, 'http://x');
    if (edge.isDown) return q.socket.destroy();
    if (pathname === '/' && q.headers.accept?.includes('text/html')) edge.visits++; // also through a service worker
    const held = edge.held[pathname];
    if (held) {
      held.isAsked();
      await held.untilReleased;
    }
    const name = pathname === '/' ? 'index.html' : pathname.slice(1);
    const file = new URL(name, oldFiles);
    const stale = edge.stale[pathname];
    const isStale = stale && stale.times-- > 0;
    if (q.method === 'GET' && (isStale || (edge.isOld && !name.includes('/') && existsSync(file)))) {
      const body = isStale ? stale.body : readFileSync(file);
      const etag = (isStale && stale.etag) || etagOf(body);
      const isSame = q.headers['if-none-match'] === etag && !(isStale && stale.etag); // under a wrong ETag it is sent
      const type = (isStale && stale.type) || TYPES[name.split('.').at(-1)];
      // As these versions were served.
      r.writeHead(isSame ? 304 : 200, { etag, 'content-type': type, 'cache-control': 'max-age=0, must-revalidate' });
      return r.end(isSame ? undefined : body);
    }
    const on = request({ host: 'localhost', port, method: q.method, path: q.url, headers: q.headers }, (answer) => {
      r.writeHead(answer.statusCode, answer.headers);
      answer.pipe(r);
    });
    on.on('error', (error) => {
      console.error('Edge', error.message);
      r.destroy();
    });
    q.pipe(on);
  });
  proxy.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  proxy.on('upgrade', (q, socket, head) => {
    const on = connect(port, 'localhost', () => {
      const lines = q.rawHeaders.reduce((all, v, i) => all + (i % 2 ? `: ${v}\r\n` : v), '');
      on.write(`${q.method} ${q.url} HTTP/1.1\r\n${lines}\r\n`);
      on.write(head);
      on.pipe(socket).pipe(on);
    });
    const end = () => {
      on.destroy();
      socket.destroy();
    };
    on.on('error', end);
    socket.on('error', end);
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  edge.base = `http://localhost:${proxy.address().port}`;
  edge.etagOf = etagOf;
  edge.stop = () => {
    for (const socket of sockets) socket.destroy();
    return new Promise((resolve) => proxy.close(resolve));
  };
  return edge;
}
