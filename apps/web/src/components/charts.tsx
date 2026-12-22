import { useId, useMemo, useRef, useState } from 'react';
import { n } from './leads.tsx';

/**
 * A small line chart drawn as SVG for the data it is given: one y axis from
 * zero, three to five hairline gridlines, a 2px line per series and a
 * crosshair that reads out every series at the pointer or the focused point.
 * Arrow keys move between points; the values are also in a table for screen
 * readers. Lines draw in once; reduced motion shows them at once.
 */
export interface Series {
  key: string;
  label: string;
  /** CSS colour token name, for example --color-accent. */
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
  height = 240,
}: {
  labels: string[];
  series: Series[];
  caption: string;
  height?: number;
}) {
  const [active, setActive] = useState<number | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  const id = useId();
  const W = 1000;
  const H = height;
  const pad = { l: 44, r: 16, t: 14, b: 30 };
  const max = useMemo(() => niceMax(Math.max(0, ...series.flatMap((s) => s.values))), [series]);
  const count = labels.length;
  const x = (i: number) => pad.l + (count <= 1 ? 0 : (i / (count - 1)) * (W - pad.l - pad.r));
  const y = (v: number) => pad.t + (1 - v / max) * (H - pad.t - pad.b);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(max * f));
  const every = Math.max(1, Math.ceil(count / 8));

  const pick = (clientX: number) => {
    const rect = svg.current?.getBoundingClientRect();
    if (!rect || count === 0) return;
    const fx = ((clientX - rect.left) / rect.width) * W;
    const i = Math.round(((fx - pad.l) / (W - pad.l - pad.r)) * (count - 1));
    setActive(Math.max(0, Math.min(count - 1, i)));
  };

  return (
    <figure className="trend">
      <div className="trend__legend" aria-hidden="true">
        {series.map((s) => (
          <span key={s.key} className="trend__key">
            <span className="trend__swatch" style={{ background: `var(${s.color})` }} />
            {s.label}
          </span>
        ))}
      </div>
      <div className="trend__plot">
        <svg
          ref={svg}
          viewBox={`0 0 ${String(W)} ${String(H)}`}
          preserveAspectRatio="none"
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
            else return;
            e.preventDefault();
          }}
        >
          {ticks.map((t) => (
            <line key={t} x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} className="trend__grid" />
          ))}
          {series.map((s) => {
            const d = s.values.map((v, i) => `${i === 0 ? 'M' : 'L'}${String(x(i))} ${String(y(v))}`).join(' ');
            return <path key={s.key} d={d} className="trend__line" style={{ stroke: `var(${s.color})` }} />;
          })}
          {active !== null ? (
            <line x1={x(active)} x2={x(active)} y1={pad.t} y2={H - pad.b} className="trend__cross" />
          ) : null}
          {active !== null
            ? series.map((s) => (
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
            <span key={t} style={{ bottom: `${String(((y(0) - y(t)) / H) * 100 + (pad.b / H) * 100)}%` }}>
              {n(t)}
            </span>
          ))}
        </div>
        <div className="trend__axis-x" aria-hidden="true">
          {labels.map((l, i) =>
            i % every === 0 || i === count - 1 ? (
              <span key={`${l}-${String(i)}`} style={{ left: `${String((x(i) / W) * 100)}%` }}>
                {l}
              </span>
            ) : null,
          )}
        </div>
        {active !== null ? (
          <div
            className="trend__tip"
            style={{ left: `${String((x(active) / W) * 100)}%` }}
            data-side={active > count / 2 ? 'left' : 'right'}
            aria-hidden="true"
          >
            <p className="trend__tip-title">{labels[active]}</p>
            {series.map((s) => (
              <p key={s.key} className="trend__tip-row">
                <span className="trend__swatch" style={{ background: `var(${s.color})` }} />
                <span>{s.label}</span>
                <strong className="num">{n(s.values[active] ?? 0)}</strong>
              </p>
            ))}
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
