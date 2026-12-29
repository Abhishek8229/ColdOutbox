import { useEffect, useRef } from 'react';

/**
 * Cobalt's ground: a generated ASCII field on an 8 by 16 cell. It maps
 * ColdOutbox's own flow: raw rows drift in from the left as dense characters,
 * cross the approval line and leave as thin, resolved traces. Runs at 30 fps
 * with a pointer lens, pauses off screen and in background tabs, and is one
 * composed still under reduced motion. Colours come from the theme tokens.
 */
export interface Lane {
  /** Vertical position, 0 to 1. */
  y: number;
  /** A fragment drawn into the lane, as raw data would look. */
  token: string;
  /** Packet speed multiplier. */
  speed: number;
  /** Drawn in the error colour on the resolved side. */
  alert?: boolean;
}

const RAMP = ' .:-=+*#%@';
const CELL_W = 8;
const CELL_H = 16;

function readColors(el: HTMLElement, graphite: boolean) {
  const s = getComputedStyle(el);
  const v = (name: string) => s.getPropertyValue(name).trim();
  return graphite
    ? {
        glyphs: [
          v('--color-graphite-glyph-1'),
          v('--color-graphite-glyph-2'),
          v('--color-graphite-glyph-3'),
          v('--color-accent-2'),
        ],
        deep: v('--color-accent-2'),
        token: v('--color-graphite-ink'),
        trace: v('--color-graphite-glyph-3'),
        alert: v('--color-error'),
      }
    : {
        glyphs: [v('--color-glyph-1'), v('--color-glyph-2'), v('--color-glyph-3'), v('--color-glyph-4')],
        deep: v('--color-accent-deep'),
        token: v('--color-accent-text'),
        trace: v('--color-glyph-3'),
        alert: v('--color-error'),
      };
}

export function AsciiField({
  lanes,
  line = 0.6,
  quiet,
  graphite = false,
  paused = false,
  className = '',
}: {
  lanes: Lane[];
  /** Where the approval line sits, 0 to 1 across. */
  line?: number;
  /** A calm region with no dense cells (for text), in 0 to 1 coordinates. */
  quiet?: { x0: number; x1: number; y0: number; y1: number };
  graphite?: boolean;
  /** Holds the current frame still (the visitor pressed pause). */
  paused?: boolean;
  className?: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const pausedRef = useRef(paused);
  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const ctx = el.getContext('2d', { alpha: true });
    if (!ctx) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let colors = readColors(el, graphite);
    let cols = 0;
    let rows = 0;
    let dpr = 1;
    let raf = 0;
    let visible = true;
    let last = 0;
    let t = reduce ? 3.2 : 0;
    const pointer = { x: -1, y: -1, on: false };
    // Buckets of glyph positions per colour, reused every frame.
    const buckets: { x: number; y: number; ch: string }[][] = [[], [], [], [], [], [], []];

    const resize = () => {
      const rect = el.getBoundingClientRect();
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      el.width = Math.max(1, Math.round(rect.width * dpr));
      el.height = Math.max(1, Math.round(rect.height * dpr));
      cols = Math.ceil(rect.width / CELL_W);
      rows = Math.ceil(rect.height / CELL_H);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.font = `500 12px ${getComputedStyle(el).getPropertyValue('--font-outlier') || 'monospace'}`;
      ctx.textBaseline = 'top';
      draw();
    };

    const laneRows = () => lanes.map((l) => Math.round(l.y * (rows - 1)));

    const draw = () => {
      if (cols === 0) return;
      ctx.clearRect(0, 0, cols * CELL_W, rows * CELL_H);
      for (const b of buckets) b.length = 0;
      const lineCol = Math.round(line * cols);
      const lr = laneRows();
      for (let r = 0; r < rows; r++) {
        const y = r / rows;
        // Distance to the nearest lane shapes the density of the raw side.
        let laneBoost = 0;
        let laneIndex = -1;
        for (let k = 0; k < lr.length; k++) {
          const d = Math.abs(r - (lr[k] ?? 0));
          if (d <= 2) {
            const v = 1 - d / 3;
            if (v > laneBoost) {
              laneBoost = v;
              laneIndex = k;
            }
          }
        }
        for (let c = 0; c < cols; c++) {
          const x = c / cols;
          let density: number;
          if (c < lineCol) {
            // Raw side: slow noise, packets travelling along the lanes toward the line.
            const n =
              0.5 +
              0.25 * Math.sin(x * 7.1 + t * 0.55 + Math.sin(y * 4.3 - t * 0.25) * 1.6) +
              0.25 * Math.cos(y * 6.2 - t * 0.38 + x * 2.4);
            density = n * 0.42;
            if (laneIndex >= 0) {
              const lane = lanes[laneIndex];
              const speed = lane?.speed ?? 1;
              const head = ((t * 0.09 * speed + laneIndex * 0.37) % 1.15) * lineCol;
              const tail = Math.max(0, 1 - Math.abs(c - head) / (lineCol * 0.34));
              density = Math.max(density, laneBoost * (0.35 + tail * 0.75));
            }
            // Fade toward the far edge so the field reads as arriving.
            density *= 0.55 + 0.45 * Math.min(1, x / Math.max(0.01, line) + 0.15);
          } else if (laneIndex >= 0 && laneBoost === 1) {
            // Resolved side: one thin trace per lane.
            const lane = lanes[laneIndex];
            const flicker = 0.5 + 0.5 * Math.sin(c * 0.9 - t * 2.2 + laneIndex);
            const ch = flicker > 0.82 ? '|' : flicker > 0.5 ? ':' : '.';
            buckets[lane?.alert ? 6 : 5]?.push({ x: c, y: r, ch });
            continue;
          } else {
            density = 0.08 + 0.06 * Math.sin(x * 9 + y * 7 + t * 0.3);
          }
          if (quiet && x >= quiet.x0 - 0.04 && x <= quiet.x1 + 0.04 && y >= quiet.y0 && y <= quiet.y1) {
            // A calm region for text: empty inside, thinning toward its edges.
            const edge = Math.min(x - (quiet.x0 - 0.04), quiet.x1 + 0.04 - x) / 0.04;
            density *= edge >= 1 ? 0 : 1 - edge;
          }
          if (pointer.on) {
            const dx = (c * CELL_W - pointer.x) / 120;
            const dy = (r * CELL_H - pointer.y) / 90;
            const d2 = dx * dx + dy * dy;
            if (d2 < 1) density += (1 - d2) * 0.35;
          }
          if (density < 0.12) continue;
          const i = Math.min(RAMP.length - 1, Math.floor(density * RAMP.length));
          const ch = RAMP[i] ?? ' ';
          if (ch === ' ') continue;
          const bucket = density > 0.93 ? 4 : density > 0.72 ? 3 : density > 0.5 ? 2 : density > 0.3 ? 1 : 0;
          buckets[bucket]?.push({ x: c, y: r, ch });
        }
      }
      const fills = [
        colors.glyphs[0],
        colors.glyphs[1],
        colors.glyphs[2],
        colors.glyphs[3],
        colors.deep,
        colors.trace,
        colors.alert,
      ];
      for (let b = 0; b < buckets.length; b++) {
        const list = buckets[b];
        if (!list || list.length === 0) continue;
        ctx.fillStyle = fills[b] ?? colors.trace;
        for (const g of list) ctx.fillText(g.ch, g.x * CELL_W, g.y * CELL_H);
      }
      // Tokens: raw fragments riding each lane on the raw side.
      ctx.fillStyle = colors.token;
      for (let k = 0; k < lanes.length; k++) {
        const lane = lanes[k];
        if (!lane) continue;
        const head = ((t * 0.09 * lane.speed + k * 0.37) % 1.15) * lineCol;
        const start = Math.round(head - lane.token.length);
        const r = lr[k] ?? 0;
        for (let i = 0; i < lane.token.length; i++) {
          const c = start + i;
          if (c < 0 || c >= lineCol) continue;
          const ch = lane.token[i];
          const cx = c / cols;
          const cy = r / rows;
          if (quiet && cx >= quiet.x0 - 0.04 && cx <= quiet.x1 + 0.04 && cy >= quiet.y0 && cy <= quiet.y1) continue;
          if (ch && ch !== ' ') ctx.fillText(ch, c * CELL_W, r * CELL_H);
        }
      }
      // The approval line.
      ctx.fillStyle = colors.glyphs[3] ?? colors.trace;
      for (let r = 1; r < rows - 1; r++) if (r % 2 === 0) ctx.fillText(':', lineCol * CELL_W, r * CELL_H);
    };

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      if (!visible || document.hidden || pausedRef.current) {
        last = 0;
        return;
      }
      if (now - last < 33) return;
      const dt = last === 0 ? 0 : Math.min(0.1, (now - last) / 1000);
      last = now;
      t += dt;
      draw();
    };

    void document.fonts.ready.then(resize);
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    const io = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? true;
      last = 0;
    });
    io.observe(el);
    const mo = new MutationObserver(() => {
      colors = readColors(el, graphite);
      draw();
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode'] });
    const host = el.parentElement ?? el;
    const onMove = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse') return;
      const rect = el.getBoundingClientRect();
      pointer.x = event.clientX - rect.left;
      pointer.y = event.clientY - rect.top;
      pointer.on = true;
    };
    const onLeave = () => {
      pointer.on = false;
    };
    if (!reduce) {
      host.addEventListener('pointermove', onMove);
      host.addEventListener('pointerleave', onLeave);
      raf = requestAnimationFrame(frame);
    }
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
      mo.disconnect();
      host.removeEventListener('pointermove', onMove);
      host.removeEventListener('pointerleave', onLeave);
    };
  }, [lanes, line, quiet, graphite]);

  return <canvas ref={canvas} className={`ascii-field ${className}`.trim()} aria-hidden="true" />;
}
