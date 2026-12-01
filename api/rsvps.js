import crypto from 'node:crypto';
import { Redis } from '@upstash/redis';
import { put, list, del, get } from '@vercel/blob';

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
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (!url || !token) return null;
  return new Redis({ url, token });
}

function hasBlobStorage() {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN);
}

async function readBlobJson(blob) {
  try {
    const priv = await get(blob.pathname, { access: 'private' });
    if (priv && priv.statusCode === 200 && priv.stream) {
      const text = await new Response(priv.stream).text();
      return JSON.parse(text);
    }
  } catch {}
  try {
    const pub = await get(blob.pathname, { access: 'public' });
    if (pub && pub.statusCode === 200 && pub.stream) {
      const text = await new Response(pub.stream).text();
      return JSON.parse(text);
    }
  } catch {}
  try {
    const res = await fetch(blob.url);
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

  if (hasBlobStorage()) {
    const { blobs } = await list({ prefix: BLOB_PREFIX });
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

  if (hasBlobStorage()) {
    const key = `${BLOB_PREFIX}${entry.id}.json`;
    const payload = JSON.stringify(entry);
    try {
      await put(key, payload, { access: 'private', contentType: 'application/json', addRandomSuffix: false });
    } catch {
      await put(key, payload, { access: 'public', contentType: 'application/json', addRandomSuffix: false });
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

  if (hasBlobStorage()) {
    const { blobs } = await list({ prefix: BLOB_PREFIX });
    if (!id) {
      if (blobs.length) await del(blobs.map(b => b.url));
      return { configured: true };
    }
    const target = blobs.find(b => b.pathname === `${BLOB_PREFIX}${id}.json`);
    if (target) await del(target.url);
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
    return Response.json({ error: 'Error al leer respuestas' }, { status: 500 });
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
    return Response.json({ ok: true, configured: result.configured, entry }, { status: 201 });
  } catch (err) {
    console.error('[api/rsvps POST]', err);
    return Response.json({ error: 'Error al guardar respuesta' }, { status: 500 });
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
    return Response.json({ error: 'Error al eliminar' }, { status: 500 });
  }
}
