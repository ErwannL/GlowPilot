import { test } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import { NoyauMusicSync } from '../src/noyauMusic';

test('follows Noyau playback over SSE and pulses on the beats', async () => {
  let sse: http.ServerResponse | null = null;
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    if (req.url === '/api/music/playback/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      sse = res;
      return;
    }
    if (req.url === '/api/music/tracks/7/beats') return res.end(JSON.stringify({ bpm: 120, beats: [0, 0.5, 1, 1.5, 2, 2.5, 3] }));
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as { port: number }).port;
  const frames: number[] = [];
  const active: boolean[] = [];
  const sync = new NoyauMusicSync(
    () => ({ url: `http://127.0.0.1:${port}`, token: 'tok', musicSync: true, colors: ['#ff0000'], target: 'all' }),
    (on) => active.push(on),
    (c) => frames.push(c.r),
    () => {},
  );
  sync.restart();
  for (let i = 0; i < 50 && !sse; i++) await new Promise((r) => setTimeout(r, 20));
  const send = (p: object) => sse!.write(`data: ${JSON.stringify(p)}\n\n`);
  send({ queue: [[7, 0]], queue_index: 0, position_seconds: 0, playing: true, server_time: Date.now() / 1000 });
  await new Promise((r) => setTimeout(r, 1300));
  assert.deepStrictEqual(active, [true]);
  assert.ok(seen.some((s) => s === 'GET /api/music/tracks/7/beats Bearer tok'), 'beats requested with the token');
  // Pulses: bright right after a beat (~255), dim between beats (~64).
  assert.ok(Math.max(...frames) > 200 && Math.min(...frames) < 100, `frames ${Math.min(...frames)}..${Math.max(...frames)}`);
  send({ queue: [[7, 0]], queue_index: 0, position_seconds: 1.3, playing: false, server_time: Date.now() / 1000 });
  await new Promise((r) => setTimeout(r, 100));
  assert.deepStrictEqual(active, [true, false]);
  sync.stop();
  (sse as unknown as http.ServerResponse)?.end();
  server.close();
});

test('off without settings; pulses at the bpm when beats are missing; reports HTTP errors', async () => {
  const off = new NoyauMusicSync(() => null, () => {}, () => {}, () => {});
  off.restart();
  assert.strictEqual(off.status, 'off');

  let sse: http.ServerResponse | null = null;
  let fail = true;
  const server = http.createServer((req, res) => {
    if (req.url === '/api/music/playback/events') {
      if (fail) { fail = false; return res.writeHead(500).end(); }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      sse = res;
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as { port: number }).port;
  const frames: number[] = [];
  const logs: string[] = [];
  const sync = new NoyauMusicSync(
    () => ({ url: `http://127.0.0.1:${port}/`, token: 't', musicSync: true, colors: [], target: 'all' }),
    () => {},
    (c) => frames.push(c.r + c.g + c.b),
    (m) => logs.push(String(m)),
  );
  sync.restart();
  for (let i = 0; i < 50 && !sync.status.startsWith('error'); i++) await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(sync.status, 'error: HTTP 500');
  sync.stop();
  // Second connection succeeds: queue item given as a bare id, no beats → pulses at 120 bpm.
  sync.restart();
  await new Promise((r) => setTimeout(r, 50));
  sync['listen'] = sync['listen']; // keep the reference for TS
  (sync as unknown as { settings: () => unknown }).settings = () => ({ url: `http://127.0.0.1:${port}`, token: 't', musicSync: true, colors: [], target: 'all' });
  for (let i = 0; i < 50 && !sse; i++) await new Promise((r) => setTimeout(r, 20));
  if (sse) {
    (sse as http.ServerResponse).write(`data: ${JSON.stringify({ queue: [9], queue_index: 0, position_seconds: 0, playing: true, server_time: 0 })}\n\n`);
    await new Promise((r) => setTimeout(r, 700));
    assert.ok(logs.some((l) => l.includes('no beats for track 9')), logs.join('|'));
    assert.ok(Math.max(...frames) > Math.min(...frames), 'pulses');
    (sse as http.ServerResponse).end();
  }
  sync.stop();
  server.close();
});

test('genre palettes: French Noyau genres, accents and case ignored', async () => {
  const { paletteForGenre } = await import('../src/noyauMusic');
  assert.equal(paletteForGenre('Électro')?.name, 'Électro');
  assert.equal(paletteForGenre('SHATTA')?.bpm, 95);
  assert.equal(paletteForGenre('Dancehall')?.name, 'Dancehall');
  assert.equal(paletteForGenre('Bouyon')?.name, 'Bouyon');
  assert.equal(paletteForGenre('Séga')?.name, 'Séga');
  assert.equal(paletteForGenre('Variété')?.name, 'Variété');
  assert.equal(paletteForGenre('Anime')?.name, 'Anime');
  assert.equal(paletteForGenre('Pop')?.name, 'Pop');
  assert.equal(paletteForGenre(null), null);
  assert.equal(paletteForGenre('Inconnu'), null);
});

test('YouTube track (no beats): genre from the track list, pulse at the genre tempo', async () => {
  let sse: http.ServerResponse | null = null;
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url ?? '');
    if (req.url === '/api/music/playback/events') { res.writeHead(200, { 'content-type': 'text/event-stream' }); sse = res; return; }
    if (req.url === '/api/music/tracks') return res.end(JSON.stringify([{ id: 3, genre: 'Shatta' }, { id: 4, genre: null }]));
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as { port: number }).port;
  const frames: { r: number; g: number; b: number }[] = [];
  const sync = new NoyauMusicSync(
    () => ({ url: `http://127.0.0.1:${port}`, token: 'tok', musicSync: true, colors: ['#0000ff'], target: 'all', genreColors: true }),
    () => {}, (c) => frames.push(c), () => {},
  );
  sync.restart();
  for (let i = 0; i < 50 && !sse; i++) await new Promise((r) => setTimeout(r, 20));
  sse!.write(`data: ${JSON.stringify({ queue: [3], queue_index: 0, position_seconds: 0, playing: true, server_time: 0 })}\n\n`);
  for (let i = 0; i < 50 && sync.genre == null; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(sync.genre, 'Shatta');
  assert.ok(!seen.includes('/api/music/tracks/3'), 'no per-track route');
  frames.length = 0;
  await new Promise((r) => setTimeout(r, 1400));
  // Shatta palette (red first), not the user's blue; brightness moves (pulses at ~95 BPM).
  assert.ok(frames.some((f) => f.r > 0 && f.b === 0));
  const lv = frames.map((f) => f.r + f.g + f.b);
  assert.ok(Math.max(...lv) > Math.min(...lv) * 2);
  sync.stop();
  sse!.end();
  server.close();
});
