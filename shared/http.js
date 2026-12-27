import { readFile } from 'node:fs/promises';
import path from 'node:path';
export async function bodyJSON(req) {
  if (!(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) throw Object.assign(new Error('Content-Type must be application/json.'), { status: 415 });
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 262144) throw Object.assign(new Error('Request must be 256 KB or smaller.'), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '')); }
  catch { throw Object.assign(new Error('Invalid JSON request.'), { status: 400 }); }
}
export const MAX_PHOTO_BYTES = 40 * 1024 * 1024;
export async function bodyPhoto(req) {
  if (req.headers['content-type'] !== 'image/jpeg') throw Object.assign(new Error('Content-Type must be image/jpeg.'), { status: 415 });
  const tooLarge = () => Object.assign(new Error('The image must be 40 MB or smaller.'), { status: 413 });
  if (Number(req.headers['content-length']) > MAX_PHOTO_BYTES) throw tooLarge();
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_PHOTO_BYTES) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
export function json(res, status, data) {
  const body=JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };
export async function staticFile(res, pathname, routes) {
  const file = routes[pathname];
  if (!file) return json(res, 404, { error: 'Not found.' });
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'", 'Referrer-Policy': 'no-referrer' });
    res.end(body);
  } catch { json(res, 404, { error: 'File not found.' }); }
}
