import { useMemo } from 'react';

/** The footer's wordmark set in the field's own characters: a 5 by 7 bitmap face, filled from the ramp. */
const FONT: Record<string, string[]> = {
  C: ['.####', '#....', '#....', '#....', '#....', '#....', '.####'],
  O: ['.###.', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  L: ['#....', '#....', '#....', '#....', '#....', '#....', '#####'],
  D: ['####.', '#...#', '#...#', '#...#', '#...#', '#...#', '####.'],
  U: ['#...#', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  T: ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..'],
  B: ['####.', '#...#', '#...#', '####.', '#...#', '#...#', '####.'],
  X: ['#...#', '#...#', '.#.#.', '..#..', '.#.#.', '#...#', '#...#'],
};
const DENSE = '%#@%%#@#%';
const SPARSE = '.:-=+';

export function AsciiWordmark({ text = 'COLDOUTBOX' }: { text?: string }) {
  const lines = useMemo(() => {
    const rows: { ch: string; dense: boolean }[][] = Array.from({ length: 7 }, () => []);
    Array.from(text).forEach((letter, li) => {
      const glyph = FONT[letter] ?? FONT.O ?? [];
      glyph.forEach((row, r) => {
        const line = rows[r];
        if (!line) return;
        Array.from(row).forEach((cell, c) => {
          // Each pixel is two characters wide so the cells read square.
          for (let k = 0; k < 2; k++) {
            const seed = (li * 31 + r * 7 + c * 3 + k) % 9;
            if (cell === '#') line.push({ ch: DENSE[seed] ?? '#', dense: true });
            else line.push({ ch: seed % 4 === 0 ? (SPARSE[seed % SPARSE.length] ?? '.') : ' ', dense: false });
          }
        });
        line.push({ ch: ' ', dense: false }, { ch: ' ', dense: false });
      });
    });
    return rows;
  }, [text]);
  return (
    <div className="ascii-wordmark" aria-hidden="true">
      <pre>
        {lines.map((line, r) => (
          <span key={r} className="ascii-wordmark__line">
            {line.map((cell, i) => (
              <span key={i} className={cell.dense ? 'ascii-wordmark__on' : undefined}>
                {cell.ch}
              </span>
            ))}
            {'\n'}
          </span>
        ))}
      </pre>
    </div>
  );
}
