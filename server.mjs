import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = 8717;
const DATA_FILE = path.join(__dirname, 'rsvps.json');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'lucho17';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function readRsvps() {
  try {
    if (!fs.existsSync(DATA_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeRsvps(list) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(list, null, 2), 'utf8');
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function checkAdmin(req) {
  return (req.headers['x-admin-password'] || '') === ADMIN_PASSWORD;
}

const server = http.createServer((req, res) => {
  const fullUrl = new URL(req.url || '/', `http://localhost:${PORT}`);
  const urlPath = decodeURIComponent(fullUrl.pathname);

  // Local RSVP API matching Vercel /api/rsvps contract
  if (urlPath === '/api/rsvps' && req.method === 'GET') {
    if (!checkAdmin(req)) return sendJson(res, 401, { error: 'Contraseña incorrecta' });
    return sendJson(res, 200, { configured: true, backend: 'local-file', items: readRsvps() });
  }

  if (urlPath === '/api/rsvps' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 100_000) req.destroy();
    });
    req.on('end', () => {
      try {
        const entry = JSON.parse(body);
        const list = readRsvps();
        list.unshift(entry);
        writeRsvps(list);
        sendJson(res, 201, { ok: true, configured: true, entry });
      } catch {
        sendJson(res, 400, { error: 'Invalid JSON' });
      }
    });
    return;
  }

  if (urlPath === '/api/rsvps' && req.method === 'DELETE') {
    if (!checkAdmin(req)) return sendJson(res, 401, { error: 'Contraseña incorrecta' });
    const id = fullUrl.searchParams.get('id');
    if (id) {
      writeRsvps(readRsvps().filter(item => item.id !== id));
    } else {
      writeRsvps([]);
    }
    return sendJson(res, 200, { ok: true, configured: true });
  }

  // Rewrite /admin -> /admin.html
  const relPath = urlPath === '/'
    ? 'index.html'
    : (urlPath === '/admin' || urlPath === '/admin/' ? 'admin.html' : urlPath.replace(/^\/+/, ''));

  const filePath = path.resolve(__dirname, relPath);

  if (!filePath.startsWith(__dirname) || path.basename(filePath) === 'rsvps.json') {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404);
      return res.end('Not found');
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME[ext] || 'application/octet-stream';
    const range = req.headers.range;

    if (range) {
      const match = /bytes=(\d*)-(\d*)/.exec(range);
      const start = match && match[1] ? parseInt(match[1], 10) : 0;
      const end = match && match[2] ? Math.min(parseInt(match[2], 10), stat.size - 1) : stat.size - 1;

      if (start >= stat.size || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        return res.end();
      }

      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Type': contentType
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, {
        'Content-Length': stat.size,
        'Accept-Ranges': 'bytes',
        'Content-Type': contentType
      });
      fs.createReadStream(filePath).pipe(res);
    }
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Serving http://localhost:${PORT}`);
});
