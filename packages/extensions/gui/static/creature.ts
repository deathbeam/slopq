// Pure and deterministic: a name in, a mirrored 10x10 pixel creature and two palette colors out.

// 8x8 pixel icons: #=currentColor, k/c/p/f = sprite tokens.
const ICON_COLORS: Record<string, string> = {
  '#': 'currentColor',
  k: 'var(--sprite-ink)',
  c: 'var(--sprite-cream)',
  p: 'var(--sprite-pink)',
  f: 'var(--sprite-face)',
};

const ICONS: Record<string, string> = {
  arrow: '##......|####....|######..|########|######..|####....|##......|........',
  plus: '...##...|...##...|...##...|########|########|...##...|...##...|...##...',
  info: '...##...|........|..####..|...##...|...##...|...##...|...##...|..####..',
  search: '.####...|#....#..|#....#..|#....#..|#....#..|.####...|.....##.|......##',
  running: '...##...|...##...|........|##....##|##....##|........|........|........',
  done: '........|......##|.....##.|....##..|##.##...|####....|.##.....|........',
  stop: '########|########|########|########|########|########|########|########',
  failed: '##....##|###..###|.######.|..####..|..####..|.######.|###..###|##....##',
  waiting: '########|.######.|..####..|...##...|...##...|..####..|.######.|########',
  pending: '........|........|........|##.##.##|##.##.##|........|........|........',
  thought: '..####..|.######.|.######.|.######.|..####..|........|..####..|...##...',
  copy: '####....|#..#....|#.####..|#.#..#..|###..#..|..#..#..|..####..|........',
  logo: '.kkkkkk.|kcccccck|kckkkkck|kckcckck|kcccccck|kcppppck|kcppppck|.kkkkkk.',
  player: '..kkkk..|.kppppk.|kppppppk|kpffffpk|kfkffkfk|kffffffk|.kffffk.|..kkkk..',
  menu: '........|########|........|########|........|########|........|........',
};

const COLORS: [string, string][] = [
  ['#a78bfa', '#e9e0ff'],
  ['#f472d0', '#ffd8f1'],
  ['#56c8f5', '#d6f5ff'],
  ['#c4a1ff', '#f1e6ff'],
  ['#ff8fc8', '#ffe1f1'],
  ['#84dcff', '#e2faff'],
  ['#d17bff', '#f3e2ff'],
  ['#62d9e8', '#dbfbff'],
];

// Half-widths for rows 0..9; mirrored across the centre. v1 profiles plus v2 block, tall and bell shapes.
const BODIES: number[][] = [
  [0, 0, 3, 3, 3, 3, 3, 3, 2, 1],
  [0, 0, 3, 3, 3, 4, 4, 4, 3, 2],
  [0, 0, 3, 4, 3, 3, 4, 4, 3, 2],
  [0, 0, 3, 3, 3, 2, 3, 3, 2, 1],
  [0, 0, 3, 3, 2, 2, 2, 2, 2, 1],
  [0, 0, 3, 3, 3, 3, 3, 4, 3, 2],
  [0, 0, 3, 3, 3, 3, 4, 4, 3, 2],
  [0, 0, 3, 3, 4, 4, 4, 3, 2, 1],
  [0, 0, 2, 3, 4, 4, 4, 3, 2, 1],
  [0, 0, 3, 4, 5, 5, 5, 4, 3, 2],
  [0, 0, 2, 2, 3, 3, 3, 3, 2, 1],
  [0, 0, 2, 2, 2, 3, 4, 4, 3, 2],
  [0, 0, 2, 3, 3, 3, 3, 4, 3, 2],
  [0, 0, 3, 4, 4, 4, 4, 4, 3, 2],
  [0, 0, 3, 4, 4, 3, 3, 4, 4, 2],
  [0, 0, 3, 4, 5, 5, 5, 5, 4, 2],
];

// Ear and antenna sets on the centre half; mirrored so each pair stays symmetric.
const TOPS: [number, number][][] = [
  [
    [3, 1],
    [3, 0],
  ],
  [
    [2, 1],
    [2, 0],
  ],
  [
    [2, 1],
    [3, 1],
    [2, 0],
  ],
  [
    [3, 1],
    [4, 1],
    [3, 0],
  ],
  [
    [4, 1],
    [4, 0],
  ],
  [
    [2, 1],
    [2, 0],
    [3, 0],
  ],
  [
    [1, 1],
    [1, 0],
  ],
  [
    [2, 1],
    [3, 1],
    [2, 0],
    [3, 0],
  ],
];

// Rows that get a one-cell side nub, wing or tail tip.
const ARMS: number[][][] = [
  [],
  [[5]],
  [[6]],
  [[4], [6]],
  [[4], [5], [6]],
  [[7], [8]],
  [[5], [8]],
  [[4], [8]],
];

export interface Creature {
  color: string;
  accent: string;
  pixels: [number, number, number][];
  eyes: [number, number][];
}

function hashName(name: string): number {
  let hash = 2166136261;
  for (let index = 0; index < name.length; index++) {
    hash = Math.imul(hash ^ name.charCodeAt(index), 16777619);
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  return (hash ^ (hash >>> 16)) >>> 0;
}

function buildCreature(
  palette: number,
  body: number,
  top: number,
  arm: number,
  eye: number,
  mouth: number,
  tint: number,
) {
  const cells: boolean[][] = Array.from({ length: 10 }, () => Array(10).fill(false));
  function set(x: number, y: number, on = true) {
    if (x < 0 || x > 4 || y < 0 || y > 9) return;
    cells[y][x] = on;
    cells[y][9 - x] = on;
  }
  const profile = BODIES[body];
  for (let y = 0; y < 10; y++) {
    for (let x = 5 - profile[y]; x <= 4; x++) if (x >= 0) set(x, y);
  }
  for (const [x, y] of TOPS[top]) set(x, y);
  for (const [y] of ARMS[arm]) set(5 - profile[y] - 1, y);

  // Keep only pixels connected to the body so an ear or tail never floats.
  const keep: boolean[][] = Array.from({ length: 10 }, () => Array(10).fill(false));
  const queue: [number, number][] = [];
  for (let y = 9; y >= 0 && queue.length === 0; y--) {
    for (let x = 0; x < 10; x++) {
      if (cells[y][x]) {
        queue.push([x, y]);
        break;
      }
    }
  }
  while (queue.length > 0) {
    const [x, y] = queue.pop()!;
    if (x < 0 || x > 9 || y < 0 || y > 9 || !cells[y][x] || keep[y][x]) continue;
    keep[y][x] = true;
    queue.push([x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]);
  }
  for (let y = 0; y < 10; y++) for (let x = 0; x < 10; x++) cells[y][x] = keep[y][x];

  // Two clear eye holes on the same face row, mirrored across the centre.
  const eyeRow = 3 + (eye >> 1);
  const eyeWidth = profile[eyeRow];
  const eyeLeft = Math.min(3, Math.max(5 - eyeWidth, 5 - eyeWidth + 1 + (eye & 1)));
  set(eyeLeft, eyeRow, false);
  const eyes: [number, number][] = [
    [eyeLeft, eyeRow],
    [9 - eyeLeft, eyeRow],
  ];
  const mouthShapes: [number, number][][] = [
    [],
    [[4, 5]],
    [
      [3, 5],
      [4, 5],
    ],
    [
      [4, 5],
      [4, 6],
    ],
  ];
  const mouthCells = mouthShapes[mouth];
  for (const [x, y] of mouthCells) if (cells[y][x]) set(x, y, false);
  if (profile[9] >= 2) set(4, 9, false);

  const painted = [
    () => false,
    (_x: number, y: number) => y >= 6,
    (_x: number, y: number) => y >= 8,
    (_x: number, y: number) => y <= 1,
  ][tint];
  const pixels: [number, number, number][] = [];
  for (let y = 0; y < 10; y++) {
    for (let x = 0; x < 10; x++) {
      if (cells[y][x]) pixels.push([x, y, painted(x, y) ? 1 : 0]);
    }
  }
  return { color: COLORS[palette][0], accent: COLORS[palette][1], pixels, eyes };
}

function pathData(cells: readonly (readonly number[])[]) {
  return cells.map(([x, y]) => `M${x} ${y}h1v1h-1z`).join('');
}

export function creature(name: string): Creature {
  const hash = hashName(String(name));
  return buildCreature(
    (hash >>> 22) & 7,
    (hash >>> 3) & 15,
    (hash >>> 7) & 7,
    (hash >>> 10) & 7,
    (hash >>> 13) & 3,
    (hash >>> 15) & 3,
    (hash >>> 17) & 3,
  );
}

export function creatureSvg(name: string): string {
  const { color, accent, pixels } = creature(name);
  const body = new Set(pixels.map(([x, y]) => `${x},${y}`));
  const primary: [number, number][] = [];
  const second: [number, number][] = [];
  for (const [x, y, tint] of pixels) (tint ? second : primary).push([x, y]);
  const edges = new Set<string>();
  for (const [x, y] of pixels) {
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]) {
      const key = `${x + dx},${y + dy}`;
      if (!body.has(key)) edges.add(key);
    }
  }
  const edge = [...edges]
    .map((key) => key.split(',').map(Number))
    .sort((left, right) => left[1] - right[1] || left[0] - right[0]);
  const accentPath = second.length ? `<path fill="${accent}" d="${pathData(second)}"/>` : '';
  return (
    `<svg class="icon" viewBox="-1 -1 12 12" shape-rendering="crispEdges" ` +
    `aria-hidden="true" focusable="false">` +
    `<path fill="#08070c" d="${pathData(edge)}"/>` +
    `<path fill="${color}" d="${pathData(primary)}"/>${accentPath}</svg>`
  );
}

export function iconPaths(name: string): string {
  const rows = ICONS[name]?.split('|');
  if (!rows) return '';
  const groups = new Map<string, number[][]>();
  for (let y = 0; y < rows.length; y++) {
    for (let x = 0; x < rows[y].length; x++) {
      const fill = ICON_COLORS[rows[y][x]];
      if (!fill) continue;
      if (!groups.has(fill)) groups.set(fill, []);
      groups.get(fill)!.push([x, y]);
    }
  }
  return [...groups]
    .map(([fill, cells]) => `<path fill="${fill}" d="${pathData(cells)}"/>`)
    .join('');
}
