import { createServer } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, rename, stat, statfs, unlink } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';

const { VIDEO_ROOT, HOHO_ORIGIN, SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY,
  SUPABASE_SERVICE_ROLE_KEY, VIDEO_SIGNING_KEY, VIDEO_PORT = '43972',
  VIDEO_STORAGE_RESERVE_BYTES = '5368709120', FFMPEG = 'ffmpeg', FFPROBE = 'ffprobe' } = process.env;

if (!path.isAbsolute(VIDEO_ROOT || '') || !HOHO_ORIGIN || new URL(HOHO_ORIGIN).origin !== HOHO_ORIGIN ||
    !SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY || !SUPABASE_SERVICE_ROLE_KEY ||
    (VIDEO_SIGNING_KEY || '').length < 32) throw new Error('Incomplete video server configuration');

const storage = await stat(VIDEO_ROOT);
if (!storage.isDirectory()) throw new Error('VIDEO_ROOT must be an existing directory');
const maxChunk = 8 * 1024 * 1024;
const active = new Set();
const encoding = new Set();
let encodeQueue = Promise.resolve();
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function database(endpoint, token, opts = {}) {
  const response = await fetch(new URL(endpoint, SUPABASE_URL), {
    ...opts,
    headers: {
      apikey: opts.admin ? SUPABASE_SERVICE_ROLE_KEY : SUPABASE_PUBLISHABLE_KEY,
      Authorization: 'Bearer ' + token,
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      ...opts.headers
    },
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new RequestError(response.status === 401 ? 401 : 502, 'Supabase rejected the request');
  return response.status === 204 ? null : response.json();
}

async function authorize(req, id, write) {
  const token = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
  if (!token) throw new RequestError(401, 'Please sign in to HoHo');
  const user = await database('/auth/v1/user', token);
  const [video] = await database('/rest/v1/video_instructions?id=eq.' + id, token);
  if (!video || (write && (video.created_by !== user.id || video.task_id))) {
    throw new RequestError(404, 'Video unavailable');
  }
  return video;
}

function updateState(id, state, duration) {
  return database('/rest/v1/video_instructions?id=eq.' + id + '&task_id=is.null',
    SUPABASE_SERVICE_ROLE_KEY, {
      admin: true, method: 'PATCH', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ state, ...(duration ? { duration_seconds: duration } : {}) })
    });
}

function run(program, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    child.stdout.on('data', data => {
      if (output.length < 4096) output += data.toString();
    });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(output) : reject(new Error('Video processing failed')));
  });
}

function paths(id) {
  return { source: path.join(VIDEO_ROOT, id + '.webm'), output: path.join(VIDEO_ROOT, id + '.mp4'),
    temp: path.join(VIDEO_ROOT, id + '.partial.mp4') };
}

async function ensureStorage() {
  const current = await stat(VIDEO_ROOT);
  if (current.dev !== storage.dev || current.ino !== storage.ino) {
    throw new RequestError(503, 'Video disk unavailable');
  }
}

async function length(file) {
  try { return (await stat(file)).size; }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
}

function queueEncoding(id, files) {
  encoding.add(id);
  encodeQueue = encodeQueue.then(async () => {
    try {
      await ensureStorage();
      const duration = Math.ceil(Number(await run(FFPROBE, [
        '-v', 'error', '-protocol_whitelist', 'file', '-show_entries', 'format=duration',
        '-of', 'default=nw=1:nk=1', files.output
      ]).catch(() => '0')));
      if (duration > 0) {
        await updateState(id, 'ready', duration);
      } else {
        await run(FFMPEG, ['-v', 'error', '-nostdin', '-y', '-protocol_whitelist', 'file',
          '-f', 'matroska', '-threads', '2', '-i', files.source, '-map', '0:v:0', '-map', '0:a:0?',
          '-vf', "scale=w='min(1920,iw)':h='min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2", '-filter_threads', '1', '-threads', '2',
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p',
          '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', files.temp]);
        const seconds = Math.ceil(Number(await run(FFPROBE, ['-v', 'error', '-show_entries',
          'format=duration', '-of', 'default=nw=1:nk=1', files.temp])));
        if (!Number.isSafeInteger(seconds) || seconds <= 0) throw new Error('Invalid encoded duration');
        await rename(files.temp, files.output);
        await updateState(id, 'ready', seconds);
      }
      await unlink(files.source).catch(() => {});
    } catch {
      await unlink(files.temp).catch(() => {});
      await updateState(id, 'failed').catch(() => {});
    } finally {
      encoding.delete(id);
    }
  });
}

const signature = (id, expiration) => createHmac('sha256', VIDEO_SIGNING_KEY)
  .update(id + ':' + expiration).digest();

async function serveVideo(req, res, id, url, file) {
  const expiration = Number(url.searchParams.get('expires'));
  const supplied = url.searchParams.get('sig') || '';
  if (!Number.isSafeInteger(expiration) || expiration <= Date.now() ||
      !/^[\da-f]{64}$/.test(supplied) || !timingSafeEqual(signature(id, expiration), Buffer.from(supplied, 'hex'))) {
    throw new RequestError(401, 'Playback grant missing or expired');
  }
  const { size } = await stat(file);
  let start = 0, end = size - 1;
  const header = req.headers.range;
  if (header) {
    const range = /^bytes=(\d*)-(\d*)$/.exec(header);
    if (range && range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(end, Number(range[2]));
    } else if (range && Number(range[2]) > 0) {
      start = Math.max(0, size - Number(range[2]));
    } else start = size;
    if (!Number.isSafeInteger(start) || start > end) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + size }).end();
      return;
    }
    res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  }
  res.writeHead(header ? 206 : 200, { 'Content-Type': 'video/mp4',
    'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 });
  if (req.method === 'HEAD') return res.end();
  await pipeline(createReadStream(file, { start, end }), res);
}

function json(res, data) {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(data));
}

async function upload(req, res, url, file) {
  const count = Number(req.headers['content-length']);
  const offset = Number(url.searchParams.get('offset'));
  if (!url.searchParams.has('offset') || !Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(count) || count < 1 || count > maxChunk) {
    throw new RequestError(400, 'Invalid upload size or offset');
  }
  const current = await length(file);
  if (offset !== current) return json(res, { offset: current });
  const chunks = [];
  let received = 0;
  for await (const chunk of req) {
    received += chunk.length;
    if (received > count) throw new RequestError(413, 'Upload chunk too large');
    chunks.push(chunk);
  }
  if (received !== count) throw new RequestError(400, 'Incomplete upload');
  const disk = await statfs(VIDEO_ROOT);
  if (disk.bavail * disk.bsize - count < Number(VIDEO_STORAGE_RESERVE_BYTES)) {
    throw new RequestError(507, 'Video disk is low on space');
  }
  const handle = await open(file, 'a');
  try {
    const { bytesWritten } = await handle.write(Buffer.concat(chunks, count));
    if (bytesWritten !== count) throw new RequestError(507, 'Upload write incomplete');
    await handle.sync();
  } catch (error) {
    await handle.truncate(current);
    throw error;
  } finally {
    await handle.close();
  }
  json(res, { offset: current + count });
}

createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Vary', 'Origin');
  if (req.headers.origin === HOHO_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', HOHO_ORIGIN);
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, PUT, POST, DELETE, OPTIONS');
  } else if (req.headers.origin) {
    res.writeHead(403).end();
    return;
  }
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
  try {
    const url = new URL(req.url, 'http://localhost');
    const [, prefix, id, action, ...extra] = url.pathname.split('/');
    if (prefix !== 'videos' || !uuid.test(id || '') || extra.length) throw new RequestError(404, 'Not found');
    await ensureStorage();
    const files = paths(id);
    if (action === 'file.mp4' && ['GET', 'HEAD'].includes(req.method)) {
      return await serveVideo(req, res, id, url, files.output);
    }
    if (action === 'play' && req.method === 'POST') {
      const video = await authorize(req, id, false);
      if (video.state !== 'ready') throw new RequestError(409, 'Video is not ready');
      const expiration = Date.now() + 15 * 60 * 1000;
      return json(res, { path: `/videos/${id}/file.mp4?expires=${expiration}&sig=${signature(id, expiration).toString('hex')}` });
    }
    const valid = (action === 'upload' && req.method === 'PUT') ||
      (action === 'finish' && req.method === 'POST') || (action === 'status' && req.method === 'GET') ||
      (action === 'draft' && req.method === 'DELETE');
    if (!valid) throw new RequestError(404, 'Not found');
    if (active.has(id)) throw new RequestError(409, 'Video request already in progress');
    active.add(id);
    try {
      const video = await authorize(req, id, true);
      if (action === 'draft') {
        if (encoding.has(id)) throw new RequestError(409, 'Wait for video processing');
        const deleted = await database('/rest/v1/video_instructions?id=eq.' + id + '&task_id=is.null',
          SUPABASE_SERVICE_ROLE_KEY, { admin: true, method: 'DELETE', headers: { Prefer: 'return=representation' } });
        if (!deleted.length) throw new RequestError(409, 'Video already assigned');
        for (const file of Object.values(files)) await unlink(file).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        return json(res, { deleted: true });
      }
      if (action === 'status') return json(res, { state: video.state });
      if (action === 'finish' && video.state === 'ready') return json(res, { state: 'ready' });
      if (action === 'finish' && encoding.has(id)) return json(res, { state: 'processing' });
      if (action === 'upload' && video.state === 'uploading') return await upload(req, res, url, files.source);
      if (action === 'finish') {
        const expected = Number(url.searchParams.get('size'));
        if (!Number.isSafeInteger(expected) || expected < 1 ||
            (await length(files.source) !== expected && !(await length(files.output)))) {
          throw new RequestError(409, 'Upload incomplete');
        }
        await updateState(id, 'processing');
        queueEncoding(id, files);
        return json(res, { state: 'processing' });
      }
      throw new RequestError(409, 'Upload closed');
    } finally {
      active.delete(id);
    }
  } catch (error) {
    if (res.headersSent || res.destroyed) { res.destroy(); return; }
    res.statusCode = error.status || 503;
    json(res, { error: error.status ? error.message : 'Video service unavailable' });
  }
}).listen(Number(VIDEO_PORT), '127.0.0.1');
