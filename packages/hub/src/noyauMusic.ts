/**
 * Follows what Noyau Musique plays (SSE /api/music/playback/events) and makes the lights pulse on the
 * beats (GET /api/music/tracks/{id}/beats). See docs/NOYAU_INTEGRATION.md. Everything degrades:
 * no beats → steady pulse at the BPM, no BPM → 120 BPM; YouTube tracks → plain colour cycle.
 */
import type { RGB } from '@glowpilot/core';

export interface NoyauSettings {
  url: string;
  token: string;
  musicSync: boolean;
  colors: string[];
  /** 'all' or a group id. */
  target: string;
  /** Pick the colours (and pulse softness) from the track's genre in Noyau; `colors` when the genre is unknown. */
  genreColors?: boolean;
}

/** Genre keyword → palette. First match wins, so specific genres come before broad ones. `decay`: pulse length (s). */
export const GENRE_PALETTES: { match: RegExp; name: string; colors: string[]; decay: number }[] = [
  { match: /metal|hardcore|punk|grunge/i, name: 'Metal', colors: ['#ff0000', '#ff3c00', '#ffffff'], decay: 0.08 },
  { match: /techno|trance|house|electro|edm|dubstep|drum|dnb|club|dance/i, name: 'Electro', colors: ['#00e5ff', '#ff00aa', '#8000ff', '#00ff40'], decay: 0.09 },
  { match: /rap|hip.?hop|trap|drill|grime/i, name: 'Rap', colors: ['#ffc400', '#8000ff', '#ff0040'], decay: 0.12 },
  { match: /reggae|dub|ska|afro|latin|salsa|reggaeton|dancehall/i, name: 'Reggae / Latin', colors: ['#00ff40', '#ffc400', '#ff2000'], decay: 0.14 },
  { match: /r.?n.?b|soul|funk|disco/i, name: 'Soul / Funk', colors: ['#ff00aa', '#ff6a00', '#a000ff'], decay: 0.14 },
  { match: /jazz|blues/i, name: 'Jazz', colors: ['#0040ff', '#ff8c1a', '#6a00ff'], decay: 0.25 },
  { match: /classi|orchestr|opera|baroque|piano/i, name: 'Classical', colors: ['#ffb070', '#ffe0b0', '#ff9040'], decay: 0.4 },
  { match: /ambient|chill|lo.?fi|downtempo|new age|sleep/i, name: 'Chill', colors: ['#0080ff', '#00c8c8', '#6040ff'], decay: 0.45 },
  { match: /folk|country|acoustic|singer/i, name: 'Folk', colors: ['#ff8020', '#ffc060', '#60c020'], decay: 0.3 },
  { match: /rock|indie|alternative/i, name: 'Rock', colors: ['#ff2000', '#ff8000', '#0040ff'], decay: 0.1 },
  { match: /pop|k-?pop|variet|chanson/i, name: 'Pop', colors: ['#ff40c0', '#00e5ff', '#ffe000'], decay: 0.12 },
];

export function paletteForGenre(genre: string | null | undefined) {
  if (!genre) return null;
  return GENRE_PALETTES.find((p) => p.match.test(genre)) ?? null;
}

interface Playback {
  queue: [number, number][] | number[];
  queue_index: number;
  position_seconds: number;
  playing: boolean;
  server_time: number;
}

interface Beats { bpm?: number | null; beats?: number[]; energy?: [number, number][] }

export class NoyauMusicSync {
  private abort: AbortController | null = null;
  private tick: NodeJS.Timeout | null = null;
  private playback: Playback | null = null;
  private receivedAt = 0;
  private beats: number[] = [];
  /** Loudness every 0.5 s ([t, 0..1]): strong pulses in loud passages, soft ones in calm passages. */
  private energy: [number, number][] = [];
  private bpm = 120;
  private trackId: number | null = null;
  private beatIndex = 0;
  private lastBeatAt = -1;
  private colorIndex = 0;
  /** Genre of the current track, from Noyau (null if unknown). */
  genre: string | null = null;
  active = false;
  status = 'off';

  constructor(
    private settings: () => NoyauSettings | null,
    /** Called when music starts (true) / stops (false): the hub pauses / restores the scene. */
    private onActive: (on: boolean) => void,
    /** Draw one frame on the target lights. */
    private render: (c: RGB) => void,
    private log: (...a: unknown[]) => void,
  ) {}

  restart() {
    this.stop();
    this.trackId = null; // reload beats/genre for the current song with the new settings
    const s = this.settings();
    if (!s?.musicSync || !s.url || !s.token) { this.status = 'off'; return; }
    void this.listen(s);
  }

  stop() {
    this.abort?.abort();
    this.abort = null;
    this.setActive(false);
  }

  private headers(s: NoyauSettings) {
    return { Authorization: `Bearer ${s.token}`, Accept: 'text/event-stream' };
  }

  /** Reads the SSE stream; reconnects after errors. */
  private async listen(s: NoyauSettings) {
    const ctrl = new AbortController();
    this.abort = ctrl;
    while (!ctrl.signal.aborted) {
      try {
        const res = await fetch(`${s.url.replace(/\/$/, '')}/api/music/playback/events`, { headers: this.headers(s), signal: ctrl.signal });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        this.status = 'listening';
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const data = chunk.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
            if (data) this.onPlayback(JSON.parse(data) as Playback, s);
          }
        }
      } catch (e) {
        if (ctrl.signal.aborted) return;
        this.status = `error: ${(e as Error).message}`;
        this.setActive(false);
      }
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }

  private currentTrack(p: Playback): number | null {
    const item = p.queue?.[p.queue_index] as unknown;
    if (Array.isArray(item)) return Number(item[0]);
    return typeof item === 'number' ? item : null;
  }

  private onPlayback(p: Playback, s: NoyauSettings) {
    this.playback = p;
    this.receivedAt = Date.now();
    const id = this.currentTrack(p);
    if (id !== this.trackId) {
      this.trackId = id;
      this.beats = [];
      this.energy = [];
      this.bpm = 120;
      this.beatIndex = 0;
      this.genre = null;
      if (id != null) { void this.loadBeats(id, s); if (s.genreColors) void this.loadGenre(id, s); }
    }
    this.setActive(!!p.playing);
  }

  private async loadBeats(id: number, s: NoyauSettings) {
    try {
      const r = await fetch(`${s.url.replace(/\/$/, '')}/api/music/tracks/${id}/beats`, { headers: { Authorization: `Bearer ${s.token}` } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const b = (await r.json()) as Beats;
      if (this.trackId !== id) return;
      this.beats = (b.beats ?? []).filter((x) => Number.isFinite(x)).sort((a, c) => a - c);
      if (b.bpm && b.bpm > 30 && b.bpm < 260) this.bpm = b.bpm;
      this.energy = (b.energy ?? []).filter((e) => Array.isArray(e) && Number.isFinite(e[0]) && Number.isFinite(e[1]));
      this.log(`noyau: track ${id}, ${this.beats.length} beats, ${this.bpm} bpm`);
    } catch (e) {
      this.log(`noyau: no beats for track ${id} (${(e as Error).message}), pulsing at ${this.bpm} bpm`);
    }
  }

  /** The track's genre: GET /api/music/tracks/{id}, else found in the track list. */
  private async loadGenre(id: number, s: NoyauSettings) {
    const base = s.url.replace(/\/$/, '');
    const h = { Authorization: `Bearer ${s.token}` };
    const pick = (t: unknown): string | null => {
      if (!t || typeof t !== 'object') return null;
      const o = t as Record<string, unknown>;
      const g = o.genre ?? o.genres ?? o.style;
      if (Array.isArray(g)) return g.filter((x) => typeof x === 'string').join(', ') || null;
      return typeof g === 'string' && g.trim() ? g.trim() : null;
    };
    try {
      let genre: string | null = null;
      const r = await fetch(`${base}/api/music/tracks/${id}`, { headers: h });
      if (r.ok) genre = pick(await r.json());
      if (!genre) {
        const l = await fetch(`${base}/api/music/tracks`, { headers: h });
        if (l.ok) {
          const j = (await l.json()) as unknown;
          const list = Array.isArray(j) ? j : ((j as { tracks?: unknown[]; items?: unknown[] })?.tracks ?? (j as { items?: unknown[] })?.items ?? []);
          genre = pick(list.find((t) => Number((t as { id?: unknown })?.id) === id));
        }
      }
      if (this.trackId !== id) return;
      this.genre = genre;
      const p = paletteForGenre(genre);
      this.log(`noyau: track ${id} genre ${genre ?? 'unknown'} → ${p ? p.name : 'your colours'}`);
    } catch (e) {
      this.log(`noyau: no genre for track ${id} (${(e as Error).message})`);
    }
  }

  private setActive(on: boolean) {
    if (on === this.active) return;
    this.active = on;
    this.onActive(on);
    if (this.tick) clearInterval(this.tick);
    this.tick = null;
    if (on) this.tick = setInterval(() => this.frame(), 30);
  }

  /** Position in the track now, from the last playback event (server clock ≈ ours on the same machine). */
  private position(): number {
    const p = this.playback;
    if (!p) return 0;
    return p.position_seconds + (Date.now() - this.receivedAt) / 1000;
  }

  private frame() {
    const s = this.settings();
    if (!s) return;
    const pal = s.genreColors ? paletteForGenre(this.genre) : null;
    const colors = (pal?.colors ?? (s.colors.length ? s.colors : ['#8b5cf6', '#f97316'])).map(hex);
    const decay = pal?.decay ?? 0.12;
    const pos = this.position();
    let sinceBeat: number;
    if (this.beats.length) {
      while (this.beatIndex > 0 && this.beats[this.beatIndex] > pos) this.beatIndex--; // seek back
      while (this.beatIndex + 1 < this.beats.length && this.beats[this.beatIndex + 1] <= pos) this.beatIndex++;
      sinceBeat = pos - this.beats[this.beatIndex];
      if (this.beats[this.beatIndex] !== this.lastBeatAt && sinceBeat >= 0) { this.lastBeatAt = this.beats[this.beatIndex]; this.colorIndex++; }
    } else {
      const period = 60 / this.bpm;
      const n = Math.floor(pos / period);
      if (n !== this.lastBeatAt) { this.lastBeatAt = n; this.colorIndex++; }
      sinceBeat = pos - n * period;
    }
    // Sharp attack on the beat, quick decay to a glow.
    // Loudness here (Noyau samples it every 0.5 s); without data, full strength.
    const e = this.energy.length ? (this.energy[Math.min(this.energy.length - 1, Math.max(0, Math.round(pos / 0.5)))]?.[1] ?? 1) : 1;
    const peak = 0.45 + 0.55 * Math.max(0, Math.min(1, e));
    const level = sinceBeat < 0 ? 0.2 : 0.2 + (peak - 0.2) * Math.exp(-sinceBeat / decay);
    const c = colors[this.colorIndex % colors.length];
    this.render({ r: Math.round(c.r * level), g: Math.round(c.g * level), b: Math.round(c.b * level) });
  }
}

function hex(h: string): RGB {
  const n = parseInt(h.replace('#', ''), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}
