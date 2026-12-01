import crypto from 'node:crypto';
import { Redis } from '@upstash/redis';
import * as vercelBlob from '@vercel/blob';
import { neon } from '@neondatabase/serverless';

const REDIS_KEY = 'lucho17:rsvps';
const BLOB_PREFIX = 'lucho17-rsvps/';

function getAdminPassword() {
  return process.env.ADMIN_PASSWORD || 'lucho17';
}

function isAuthorized(request) {
  const provided = request.headers.get('x-admin-password') || '';
  const expected = getAdminPassword();
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function getRedisClient() {
  let url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  let token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

  // Support custom env prefixes configured in Vercel Marketplace (e.g. STORAGE_REST_API_URL)
  if (!url || !token) {
    for (const key of Object.keys(process.env)) {
      if (key.endsWith('_REST_API_URL') || key.endsWith('_REDIS_REST_URL')) {
        const prefix = key.replace(/_URL$/, '');
        const candidateUrl = process.env[key];
        const candidateToken = process.env[`${prefix}_TOKEN`];
        if (candidateUrl && candidateToken) {
          url = candidateUrl;
          token = candidateToken;
          break;
        }
      }
    }
  }

  if (!url || !token) return null;
  return new Redis({ url, token });
}

function hasBlobStorage() {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);
}

function getPostgresClient() {
  const conn = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_URL_NON_POOLING;
  if (!conn) return null;
  return neon(conn);
}

async function ensurePgTable(sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS lucho17_rsvps (
      id TEXT PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      data JSONB NOT NULL
    )
  `;
}

async function readBlobJson(blob) {
  if (typeof vercelBlob.get === 'function') {
    for (const access of ['private', 'public']) {
      try {
        const res = await vercelBlob.get(blob.pathname, { access, useCache: false });
        if (res && res.statusCode === 200 && res.stream) {
          const text = await new Response(res.stream).text();
          return JSON.parse(text);
        }
      } catch {}
    }
  }

  try {
    const headers = process.env.BLOB_READ_WRITE_TOKEN
      ? { Authorization: `Bearer ${process.env.BLOB_READ_WRITE_TOKEN}` }
      : {};
    const res = await fetch(blob.url, { headers, cache: 'no-store' });
    if (res.ok) return await res.json();
  } catch {}

  try {
    const res = await fetch(blob.url, { cache: 'no-store' });
    if (res.ok) return await res.json();
  } catch {}

  return null;
}

async function loadAllRsvps() {
  const redis = getRedisClient();
  if (redis) {
    const raw = await redis.lrange(REDIS_KEY, 0, -1);
    const items = raw
      .map(item => (typeof item === 'string' ? JSON.parse(item) : item))
      .filter(Boolean);
    return { configured: true, backend: 'redis', items };
  }

  const sql = getPostgresClient();
  if (sql) {
    await ensurePgTable(sql);
    const rows = await sql`SELECT data FROM lucho17_rsvps ORDER BY created_at DESC`;
    const items = rows.map(r => (typeof r.data === 'string' ? JSON.parse(r.data) : r.data)).filter(Boolean);
    return { configured: true, backend: 'postgres', items };
  }

  if (hasBlobStorage()) {
    const { blobs } = await vercelBlob.list({ prefix: BLOB_PREFIX });
    const sorted = [...blobs].sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt));
    const parsed = await Promise.all(sorted.map(readBlobJson));
    return { configured: true, backend: 'blob', items: parsed.filter(Boolean) };
  }

  return { configured: false, backend: 'none', items: [] };
}

async function saveRsvpEntry(entry) {
  const redis = getRedisClient();
  if (redis) {
    await redis.lpush(REDIS_KEY, JSON.stringify(entry));
    return { configured: true, backend: 'redis' };
  }

  const sql = getPostgresClient();
  if (sql) {
    await ensurePgTable(sql);
    await sql`
      INSERT INTO lucho17_rsvps (id, data)
      VALUES (${entry.id}, ${JSON.stringify(entry)}::jsonb)
      ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data
    `;
    return { configured: true, backend: 'postgres' };
  }

  if (hasBlobStorage()) {
    const key = `${BLOB_PREFIX}${entry.id}.json`;
    const payload = JSON.stringify(entry);
    try {
      await vercelBlob.put(key, payload, {
        access: 'public',
        contentType: 'application/json',
        addRandomSuffix: false
      });
    } catch {
      await vercelBlob.put(key, payload, {
        access: 'private',
        contentType: 'application/json',
        addRandomSuffix: false
      });
    }
    return { configured: true, backend: 'blob' };
  }

  return { configured: false, backend: 'none' };
}

async function deleteRsvpEntries(id) {
  const redis = getRedisClient();
  if (redis) {
    if (!id) {
      await redis.del(REDIS_KEY);
      return { configured: true };
    }
    const { items } = await loadAllRsvps();
    const kept = items.filter(x => x.id !== id);
    await redis.del(REDIS_KEY);
    if (kept.length > 0) {
      await redis.rpush(REDIS_KEY, ...kept.map(x => JSON.stringify(x)));
    }
    return { configured: true };
  }

  const sql = getPostgresClient();
  if (sql) {
    await ensurePgTable(sql);
    if (!id) {
      await sql`DELETE FROM lucho17_rsvps`;
    } else {
      await sql`DELETE FROM lucho17_rsvps WHERE id = ${id}`;
    }
    return { configured: true };
  }

  if (hasBlobStorage()) {
    const { blobs } = await vercelBlob.list({ prefix: BLOB_PREFIX });
    if (!id) {
      if (blobs.length) await vercelBlob.del(blobs.map(b => b.url));
      return { configured: true };
    }
    const target = blobs.find(b => b.pathname === `${BLOB_PREFIX}${id}.json`);
    if (target) await vercelBlob.del(target.url);
    return { configured: true };
  }

  return { configured: false };
}

export async function GET(request) {
  if (!isAuthorized(request)) {
    return Response.json({ error: 'Contraseña incorrecta' }, { status: 401 });
  }
  try {
    const result = await loadAllRsvps();
    return Response.json(result, {
      status: 200,
      headers: { 'Cache-Control': 'no-store' }
    });
  } catch (err) {
    console.error('[api/rsvps GET]', err);
    return Response.json({ error: 'Error al leer respuestas', detail: String(err?.message || err) }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const body = await request.json();
    const guestName = String(body?.guestName || '').trim().slice(0, 120);
    if (!guestName) {
      return Response.json({ error: 'Nombre requerido' }, { status: 400 });
    }

    const entry = {
      id: String(body.id || Date.now().toString(36) + Math.random().toString(36).slice(2, 6)).replace(/[^a-zA-Z0-9_-]/g, ''),
      createdAt: String(body.createdAt || new Date().toLocaleString('es-AR', { dateStyle: 'short', timeStyle: 'short' })).slice(0, 40),
      attending: Boolean(body.attending),
      guestName,
      guestContact: String(body.guestContact || '').trim().slice(0, 100),
      diets: Array.isArray(body.diets) ? body.diets.slice(0, 10).map(d => String(d).slice(0, 60)) : [],
      dietNotes: String(body.dietNotes || '').trim().slice(0, 500),
      songRequest: String(body.songRequest || '').trim().slice(0, 140),
      message: String(body.message || '').trim().slice(0, 500)
    };

    const result = await saveRsvpEntry(entry);
    return Response.json({ ok: true, configured: result.configured, backend: result.backend, entry }, { status: 201 });
  } catch (err) {
    console.error('[api/rsvps POST]', err);
    return Response.json({ error: 'Error al guardar respuesta', detail: String(err?.message || err) }, { status: 500 });
  }
}

export async function DELETE(request) {
  if (!isAuthorized(request)) {
    return Response.json({ error: 'Contraseña incorrecta' }, { status: 401 });
  }
  try {
    const url = new URL(request.url);
    const id = url.searchParams.get('id') || '';
    const result = await deleteRsvpEntries(id);
    return Response.json({ ok: true, configured: result.configured }, { status: 200 });
  } catch (err) {
    console.error('[api/rsvps DELETE]', err);
    return Response.json({ error: 'Error al eliminar', detail: String(err?.message || err) }, { status: 500 });
  }
}
