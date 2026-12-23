import { useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { n } from './leads.tsx';

/**
 * A small line chart drawn as SVG for the data it is given: one y axis from
 * zero, five hairline gridlines, a 2px line per series and a crosshair that
 * reads out every series at the pointer or the focused point. Arrow keys move
 * between points; the values are also in a table for screen readers.
 *
 * The drawing is measured to its box so one SVG unit is one pixel, which keeps
 * strokes even at any width. Lines draw in when a period first appears; a
 * change of values within the same period moves the existing lines instead of
 * redrawing them, and a refetch that returns the same numbers changes nothing.
 * Reduced motion shows them at once. The legend keys show or hide a series.
 */
export interface Series {
  key: string;
  label: string;
  /** CSS colour token name, for example --tone-accepted. */
  color: string;
  values: number[];
}

function niceMax(v: number): number {
  if (v <= 4) return 4;
  const pow = 10 ** Math.floor(Math.log10(v));
  const step = [1, 2, 2.5, 5, 10].find((s) => s * pow * 4 >= v) ?? 10;
  return step * pow * 4;
}

export function TrendChart({
  labels,
  series,
  caption,
  emptyText = 'Nothing recorded in this period.',
  busy = false,
  height = 260,
}: {
  labels: string[];
  series: Series[];
  caption: string;
  /** Shown over the empty grid when every visible value is zero. */
  emptyText?: string;
  /** True while a new period loads; the previous drawing stays, dimmed. */
  busy?: boolean;
  height?: number;
}) {
  const [active, setActive] = useState<number | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const [width, setWidth] = useState(1000);
  const plot = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const id = useId();

  useEffect(() => {
    const el = plot.current;
    if (!el) return;
    const measure = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) setWidth(w);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, []);

  const W = width;
  const H = height;
  const pad = { l: 44, r: 12, t: 12, b: 28 };
  const shown = series.filter((s) => !hidden.has(s.key));
  const max = niceMax(Math.max(0, ...shown.flatMap((s) => s.values)));
  const empty = shown.every((s) => s.values.every((v) => v === 0));
  const count = labels.length;
  const x = (i: number) => pad.l + (count <= 1 ? 0 : (i / (count - 1)) * (W - pad.l - pad.r));
  const y = (v: number) => pad.t + (1 - v / max) * (H - pad.t - pad.b);
  const ticks = [...new Set([0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(max * f)))];
  const every = Math.max(1, Math.ceil(count / Math.max(2, Math.floor(W / 110))));
  // A new period draws the lines in again; anything else morphs them.
  const period = labels.join('|');

  const pick = (clientX: number) => {
    const rect = svg.current?.getBoundingClientRect();
    if (!rect || count === 0) return;
    const fx = clientX - rect.left;
    const i = Math.round(((fx - pad.l) / (W - pad.l - pad.r)) * (count - 1));
    setActive(Math.max(0, Math.min(count - 1, i)));
  };
  const toggle = (key: string) => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else if (series.length - next.size > 1) next.add(key);
      return next;
    });
  };
  const tipLeft = active !== null ? x(active) : 0;

  return (
    <figure className="trend" data-busy={busy || undefined} aria-busy={busy || undefined}>
      <div className="trend__legend" role="group" aria-label="Show or hide a line">
        {series.map((s) => (
          <button
            key={s.key}
            type="button"
            className="trend__key"
            aria-pressed={!hidden.has(s.key)}
            onClick={() => {
              toggle(s.key);
            }}
          >
            <span className="trend__swatch" style={{ background: `var(${s.color})` }} aria-hidden="true" />
            {s.label}
          </button>
        ))}
      </div>
      <div className="trend__plot" ref={plot} style={{ height: `${String(H)}px` }}>
        <svg
          ref={svg}
          width={W}
          height={H}
          viewBox={`0 0 ${String(W)} ${String(H)}`}
          className="trend__svg"
          role="img"
          aria-labelledby={`${id}-cap`}
          tabIndex={0}
          onPointerMove={(e) => {
            pick(e.clientX);
          }}
          onPointerLeave={() => {
            setActive(null);
          }}
          onFocus={() => {
            setActive((a) => a ?? count - 1);
          }}
          onBlur={() => {
            setActive(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') setActive((a) => Math.max(0, (a ?? count) - 1));
            else if (e.key === 'ArrowRight') setActive((a) => Math.min(count - 1, (a ?? -1) + 1));
            else if (e.key === 'Home') setActive(0);
            else if (e.key === 'End') setActive(count - 1);
            else return;
            e.preventDefault();
          }}
        >
          {ticks.map((t) => (
            <line
              key={t}
              x1={pad.l}
              x2={W - pad.r}
              y1={y(t)}
              y2={y(t)}
              className={t === 0 ? 'trend__grid trend__grid--base' : 'trend__grid'}
            />
          ))}
          {active !== null ? (
            <line x1={x(active)} x2={x(active)} y1={pad.t} y2={H - pad.b} className="trend__cross" />
          ) : null}
          {empty
            ? null
            : shown.map((s, si) => {
                const d = s.values
                  .map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`)
                  .join(' ');
                return (
                  <path
                    key={`${period}-${s.key}`}
                    d={d}
                    pathLength={1}
                    className="trend__line"
                    style={
                      {
                        stroke: `var(${s.color})`,
                        d: `path("${d}")`,
                        '--i': String(si),
                      } as CSSProperties
                    }
                  />
                );
              })}
          {active !== null && !empty
            ? shown.map((s) => (
                <circle
                  key={s.key}
                  cx={x(active)}
                  cy={y(s.values[active] ?? 0)}
                  r={4}
                  className="trend__dot"
                  style={{ fill: `var(${s.color})` }}
                />
              ))
            : null}
        </svg>
        <div className="trend__axis-y" aria-hidden="true">
          {ticks.map((t) => (
            <span key={t} style={{ top: `${String(y(t))}px` }}>
              {n(t)}
            </span>
          ))}
        </div>
        <div className="trend__axis-x" aria-hidden="true">
          {labels.map((l, i) =>
            i % every === 0 || i === count - 1 ? (
              <span
                key={`${l}-${String(i)}`}
                style={{ left: `${String(x(i))}px` }}
                data-edge={i === 0 ? 'start' : i === count - 1 ? 'end' : undefined}
              >
                {l}
              </span>
            ) : null,
          )}
        </div>
        {empty ? (
          <p className="trend__empty" style={{ bottom: `${String(pad.b)}px` }}>
            <span>{emptyText}</span>
          </p>
        ) : null}
        {active !== null ? (
          <div
            className="trend__tip"
            style={{ left: `${String(tipLeft)}px` }}
            data-side={tipLeft > W / 2 ? 'left' : 'right'}
            aria-hidden="true"
          >
            <p className="trend__tip-title">{labels[active]}</p>
            {series.map((s) =>
              hidden.has(s.key) ? null : (
                <p key={s.key} className="trend__tip-row">
                  <span className="trend__swatch" style={{ background: `var(${s.color})` }} />
                  <span>{s.label}</span>
                  <strong className="num">{n(s.values[active] ?? 0)}</strong>
                </p>
              ),
            )}
          </div>
        ) : null}
      </div>
      <figcaption id={`${id}-cap`} className="trend__caption">
        {caption}
      </figcaption>
      <table className="visually-hidden">
        <caption>{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Period</th>
            {series.map((s) => (
              <th key={s.key} scope="col">
                {s.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {labels.map((l, i) => (
            <tr key={`${l}-${String(i)}`}>
              <th scope="row">{l}</th>
              {series.map((s) => (
                <td key={s.key}>{n(s.values[i] ?? 0)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
