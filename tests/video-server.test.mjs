import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

test('video upload can retry, encoding creates MP4, and playback is authorized and seekable', {
  skip: process.env.HOHO_TEST_VIDEO !== '1',
  timeout: 30000
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'hoho-video-test-'));
  const id = 'abcdef12-0000-0000-0000-000000000001';
  const row = { id, created_by: 'manager', recipient_id: 'staff', task_id: null, state: 'uploading' };
  const reply = (res, value) => res.end(JSON.stringify(value));
  const supabase = createServer(async (req, res) => {
    const user = req.headers.authorization?.slice(7);
    if (req.url === '/auth/v1/user') return reply(res, { id: user });
    if (req.method === 'PATCH') {
      assert.equal(user, 'test-service-role');
      let input = '';
      for await (const piece of req) input += piece;
      Object.assign(row, JSON.parse(input));
      res.writeHead(204).end();
      return;
    }
    return reply(res, user === 'manager' || (user === 'staff' && row.task_id) ? [row] : []);
  }).listen(0, '127.0.0.1');
  await once(supabase, 'listening');
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const child = spawn(process.execPath, ['video-server/server.mjs'], {
    env: { ...process.env, VIDEO_PORT: String(port), VIDEO_ROOT: root, HOHO_ORIGIN: 'http://localhost:8000',
      SUPABASE_URL: 'http://127.0.0.1:' + supabase.address().port,
      SUPABASE_PUBLISHABLE_KEY: 'test-public', SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
      VIDEO_SIGNING_KEY: 'test signing key with over 32 characters', VIDEO_STORAGE_RESERVE_BYTES: '0' }
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    supabase.closeAllConnections();
    await new Promise(resolve => supabase.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + port;
  const api = (action, method = 'GET', user = 'manager', body) =>
    fetch(base + '/videos/' + id + '/' + action, { method, headers: { Authorization: 'Bearer ' + user }, body });
  for (let tries = 0; ; tries++) {
    try { await fetch(base + '/'); break; }
    catch (error) {
      if (tries >= 20) throw error;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  const sample = path.join(root, 'sample.webm');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'testsrc2=size=320x180:rate=15', '-t', '1', '-c:v', 'libvpx', '-threads', '1', sample]);
  const bytes = await readFile(sample);
  const split = Math.floor(bytes.length / 2);
  for (const offset of [0, 0, split]) {
    const response = await api('upload?offset=' + offset, 'PUT', 'manager',
      bytes.subarray(offset, offset === 0 ? split : undefined));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).offset, offset === 0 ? split : bytes.length);
  }
  assert.equal((await api('finish?size=' + bytes.length, 'POST')).status, 200);
  for (let tries = 0; row.state === 'processing' && tries < 80; tries++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(row.state, 'ready');
  assert.equal((await api('play', 'POST', 'staff')).status, 404);
  row.task_id = 'assigned-task';
  assert.equal((await api('play', 'POST', 'other')).status, 404);
  const grant = await api('play', 'POST', 'staff');
  assert.equal(grant.status, 200);
  const { path: playback } = await grant.json();
  const part = await fetch(base + playback, { headers: { Range: 'bytes=0-15' } });
  assert.equal(part.status, 206);
  assert.match(part.headers.get('content-range'), /^bytes 0-15\/\d+$/);
  assert.match(Buffer.from(await part.arrayBuffer()).toString(), /ftyp/);
  assert.equal((await fetch(base + playback + 'bad')).status, 401);
  assert.equal((await fetch(base + playback.split('?')[0])).status, 401);
});
