import sharp from 'sharp';

export const owner = Object.freeze({ id: 'c91419a0-ad57-4044-8287-d4ae1f7650b3',
  email: 'yahaha-handmade-v1@example.test', displayName: 'Yahaha Workshop (handmade)' });

export const demos = [
  {
    gameId: 'b246750a-ee2b-4d42-b735-cc846c8d7001', versionId: 'd2d43ece-4f17-46fc-b972-d90d14cd7001',
    spriteId: '6b8388d8-b9aa-41b0-86b0-42dfc15a7001',
    spec: { title: 'Night Tide Buoys', description: 'Steer a survey boat through the harbor and collect all three amber buoys.', tags: ['Handmade', 'Collection'] },
    palette: { background: '#143345', wall: '#37606E', player: '#90E6D6', accent: '#FFC36A' },
    win: { kind: 'collect', target: 3 },
    map: [
      '..........', '.P..*.....', '######.###', '..........',
      '.*...#....', '####.#....', '..........', '.......*..',
    ],
    art: [
      '............', '.....L......', '.....LL.....', '.....L.L....',
      '.....L..L...', '.....L...L..', '.....LLLLLL.', '...MMMMMMM..',
      '..MMMMMMMMM.', '...MMMMMMM..', '....MMMMM...', '............',
    ],
    inks: { L: '#F5FFF0', M: '#90E6D6' },
  },
  {
    gameId: 'b246750a-ee2b-4d42-b735-cc846c8d7002', versionId: 'd2d43ece-4f17-46fc-b972-d90d14cd7002',
    spriteId: '6b8388d8-b9aa-41b0-86b0-42dfc15a7002',
    spec: { title: 'Paper Crane Post', description: 'Carry a folded letter through the sorting shelves to the scarlet dispatch hatch.', tags: ['Handmade', 'Maze'] },
    palette: { background: '#F1DCBC', wall: '#554460', player: '#6B2254', accent: '#B33144' },
    win: { kind: 'reachExit' },
    map: [
      'P..#......#.', '.#.#.####.#.', '.#...#....#.', '.###.#.##.#.',
      '...#.#.##...', '##.#.#.####.', '...#...#....', '.######..##E',
    ],
    art: [
      '............', '........V...', '.......VV...', '.V....VVLV..',
      '.VV..VVVLL..', '..VVVVVLL...', '...VVVLL....', '..VVVLL.....',
      '.VVVLL......', '...LL.......', '............', '............',
    ],
    inks: { V: '#6B2254', L: '#A3486C' },
  },
];

export function sceneFor(demo) {
  const grid = { width: demo.map[0].length, height: demo.map.length, walls: [] };
  let player;
  const entities = [];
  for (const [y, row] of demo.map.entries()) {
    if (row.length !== grid.width || !/^[.P#*E]+$/.test(row)) throw new Error('Invalid authored map');
    for (const [x, marker] of [...row].entries()) {
      if (marker === '#') grid.walls.push({ x, y });
      if (marker === 'P') {
        if (player) throw new Error('Duplicate spawn');
        player = { x, y, speed: 5, health: 1, sprite: `assets/${demo.spriteId}.png` };
      }
      if (marker === '*' || marker === 'E') entities.push({ id: `goal-${entities.length + 1}`,
        type: marker === '*' ? 'collectible' : 'exit', x, y });
    }
  }
  return { dslVersion: 1, grid, player, entities, rules: { win: demo.win }, palette: demo.palette };
}

export function spriteFor(art, inks) {
  if (art.length !== 12 || art.some((row) => row.length !== 12)) throw new Error('Expected 12×12 pixel art');
  const raw = Buffer.alloc(12 * 12 * 4);
  for (const [index, pixel] of [...art.join('')].entries()) {
    if (pixel === '.') continue;
    if (!Object.hasOwn(inks, pixel)) throw new Error('Unknown sprite ink');
    Buffer.from(inks[pixel].slice(1), 'hex').copy(raw, index * 4);
    raw[index * 4 + 3] = 255;
  }
  return sharp(raw, { raw: { width: 12, height: 12, channels: 4 } }).png().toBuffer();
}
