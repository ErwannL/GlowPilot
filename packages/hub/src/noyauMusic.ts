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

/**
 * Genre → palette. Noyau genres are French (Électro, Shatta, Variété, Séga…): matched without accents or case.
 * First match wins, so specific genres come before broad ones. `decay`: pulse length (s).
 * `bpm`: typical tempo, used to pulse when Noyau has no beats for the track (YouTube).
 */
export interface GenrePalette { match: RegExp; name: string; colors: string[]; decay: number; bpm: number }
export const GENRE_PALETTES: GenrePalette[] = [
  { match: /shatta/, name: 'Shatta', colors: ['#ff0040', '#ffc400', '#00ff40'], decay: 0.1, bpm: 95 },
  { match: /bouyon/, name: 'Bouyon', colors: ['#ffe000', '#ff2000', '#00ff40', '#ff00aa'], decay: 0.08, bpm: 160 },
  { match: /dancehall/, name: 'Dancehall', colors: ['#00ff40', '#ffc400', '#ff00aa'], decay: 0.11, bpm: 95 },
  { match: /sega|maloya/, name: 'Séga', colors: ['#ff6a00', '#ffc400', '#00c8ff'], decay: 0.12, bpm: 120 },
  { match: /metal|hardcore|punk|grunge/, name: 'Metal', colors: ['#ff0000', '#ff3c00', '#ffffff'], decay: 0.08, bpm: 140 },
  { match: /techno|trance|house|electro|edm|dubstep|drum|dnb|club|dance/, name: 'Électro', colors: ['#00e5ff', '#ff00aa', '#8000ff', '#00ff40'], decay: 0.09, bpm: 128 },
  { match: /anime|j-?pop|j-?rock|otaku/, name: 'Anime', colors: ['#ff40c0', '#40a0ff', '#ffe000', '#a040ff'], decay: 0.11, bpm: 140 },
  { match: /rap|hip.?hop|trap|drill|grime/, name: 'Rap', colors: ['#ffc400', '#8000ff', '#ff0040'], decay: 0.12, bpm: 90 },
  { match: /reggae|dub|ska|afro|latin|salsa|reggaeton|zouk|kompa/, name: 'Reggae / Latin', colors: ['#00ff40', '#ffc400', '#ff2000'], decay: 0.14, bpm: 90 },
  { match: /r.?n.?b|soul|funk|disco/, name: 'Soul / Funk', colors: ['#ff00aa', '#ff6a00', '#a000ff'], decay: 0.14, bpm: 110 },
  { match: /jazz|blues/, name: 'Jazz', colors: ['#0040ff', '#ff8c1a', '#6a00ff'], decay: 0.25, bpm: 100 },
  { match: /classi|orchestr|opera|baroque|piano/, name: 'Classique', colors: ['#ffb070', '#ffe0b0', '#ff9040'], decay: 0.4, bpm: 70 },
  { match: /ambient|chill|lo.?fi|downtempo|new age|sleep/, name: 'Chill', colors: ['#0080ff', '#00c8c8', '#6040ff'], decay: 0.45, bpm: 75 },
  { match: /folk|country|acoustic|singer/, name: 'Folk', colors: ['#ff8020', '#ffc060', '#60c020'], decay: 0.3, bpm: 100 },
  { match: /variete|chanson/, name: 'Variété', colors: ['#ff6080', '#ffb040', '#8060ff'], decay: 0.18, bpm: 110 },
  { match: /rock|indie|alternative/, name: 'Rock', colors: ['#ff2000', '#ff8000', '#0040ff'], decay: 0.1, bpm: 120 },
  { match: /pop|k-?pop/, name: 'Pop', colors: ['#ff40c0', '#00e5ff', '#ffe000'], decay: 0.12, bpm: 118 },
];

/** "Électro" → "electro": lower case, no accents. */
export const normalizeGenre = (g: string) => g.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

export function paletteForGenre(genre: string | null | undefined): GenrePalette | null {
  if (!genre) return null;
  const g = normalizeGenre(genre);
  return GENRE_PALETTES.find((p) => p.match.test(g)) ?? null;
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
  /** True when the BPM came from Noyau's analysis (otherwise the genre's typical tempo is used). */
  private bpmKnown = false;
  /** Track list cache (id → genre): Noyau has no per-track route, only GET /api/music/tracks. */
  private genres = new Map<number, string | null>();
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
    this.genres.clear();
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
      this.bpmKnown = false;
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
      if (b.bpm && b.bpm > 30 && b.bpm < 260) { this.bpm = b.bpm; this.bpmKnown = true; }
      this.energy = (b.energy ?? []).filter((e) => Array.isArray(e) && Number.isFinite(e[0]) && Number.isFinite(e[1]));
      this.log(`noyau: track ${id}, ${this.beats.length} beats, ${this.bpm} bpm`);
    } catch (e) {
      this.log(`noyau: no beats for track ${id} (${(e as Error).message}), pulsing at ${this.bpm} bpm`);
    }
  }

  /** The track's genre, from the track list (cached; reloaded when a track is not in it yet). */
  private async loadGenre(id: number, s: NoyauSettings) {
    try {
      if (!this.genres.has(id)) {
        const r = await fetch(`${s.url.replace(/\/$/, '')}/api/music/tracks`, { headers: { Authorization: `Bearer ${s.token}` } });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = (await r.json()) as unknown;
        const list = (Array.isArray(j) ? j : ((j as { tracks?: unknown[] })?.tracks ?? (j as { items?: unknown[] })?.items ?? [])) as { id?: unknown; genre?: unknown }[];
        for (const t of list) {
          const tid = Number(t?.id);
          if (Number.isFinite(tid)) this.genres.set(tid, typeof t.genre === 'string' && t.genre.trim() ? t.genre.trim() : null);
        }
      }
      if (this.trackId !== id) return;
      this.genre = this.genres.get(id) ?? null;
      const p = paletteForGenre(this.genre);
      this.log(`noyau: track ${id} genre ${this.genre ?? 'unknown'} → ${p ? `${p.name} palette` : 'your colours'}`);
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
      // No beats (YouTube): pulse at Noyau's BPM if known, else the genre's typical tempo, else 120.
      const period = 60 / (this.bpmKnown ? this.bpm : (pal?.bpm ?? this.bpm));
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
