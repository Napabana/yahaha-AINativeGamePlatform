const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const string = (minLength, maxLength) => ({ type: 'string', minLength, maxLength });
const choice = (...values) => ({ type: 'string', enum: values });
const list = (items, maxItems) => ({ type: 'array', items, maxItems });
const object = (properties, optional = []) => ({ type: 'object', properties,
  required: Object.keys(properties).filter((key) => !optional.includes(key)), additionalProperties: false });
const point = { x: integer(0, 63), y: integer(0, 63) };
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const spritePattern = /^assets\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/;
const sprite = { type: 'string', pattern: spritePattern.source };
const color = { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' };
const winKinds = ['collect', 'reachExit', 'survive'];
const entityKinds = ['collectible', 'chaser', 'exit'];
export const metadata = { title: string(1, 64), description: string(1, 240), tags: list(string(1, 20), 5) };
export const specSchema = object({ ...metadata, winKind: choice(...winKinds), mechanics: string(1, 240),
  assetPlan: list(object({ artifactId: { type: 'string', pattern: uuid.source }, role: choice('background', 'player', ...entityKinds) }), 3),
  acceptance: string(1, 160) });
export const sceneSchema = object({
  dslVersion: integer(1, 1), grid: object({ width: integer(8, 64), height: integer(8, 64), walls: list(object(point), 512) }),
  player: object({ ...point, speed: integer(1, 6), health: integer(1, 5), sprite }, ['sprite']),
  entities: list(object({ id: { ...string(1, 32), pattern: '^[A-Za-z0-9_-]+$' }, type: choice(...entityKinds), ...point, sprite }, ['sprite']), 128),
  rules: object({ win: object({ kind: choice(...winKinds), target: integer(1, 128) }, ['target']),
    timeLimitSec: integer(10, 180), enemySpeed: integer(1, 6) }, ['timeLimitSec', 'enemySpeed']),
  palette: object({ background: color, wall: color, player: color, accent: color }), backgroundSprite: sprite,
}, ['backgroundSprite']);

function expectedShape(schema) {
  switch (schema.type) {
    case 'object': return 'object with no extra fields';
    case 'array': return `array (at most ${schema.maxItems} items)`;
    case 'integer': return `integer (${schema.minimum}–${schema.maximum})`;
    case 'string': {
      const size = schema.maxLength === undefined ? '' : ` (${schema.minLength ?? 0}–${schema.maxLength} characters)`;
      const format = schema.enum ? ' from the allowed values' : schema.pattern ? ' matching the required format' : '';
      return `${schema.minLength ? 'nonblank ' : ''}string${size}${format}`;
    }
  }
}

function actualShape(value) {
  if (value === undefined) return 'missing';
  if (value === null) return 'null';
  if (typeof value === 'string') return `string (${[...value].length} characters)`;
  if (Array.isArray(value)) return `array (${value.length} item(s))`;
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

// Paths come only from known schema fields or array indices. Never report submitted keys or values.
export function schemaMismatch(schema, value, path = '$') {
  const mismatch = (actual = actualShape(value)) => ({ path, expected: expectedShape(schema), actual });
  switch (schema.type) {
    case 'object':
      if (!value || typeof value !== 'object' || Array.isArray(value)) return mismatch();
      if (Object.keys(value).some((key) => !Object.hasOwn(schema.properties, key))) return mismatch('object with an unexpected field');
      for (const key of schema.required) if (!Object.hasOwn(value, key)) {
        return { path: `${path}.${key}`, expected: expectedShape(schema.properties[key]), actual: 'missing' };
      }
      for (const [key, item] of Object.entries(value)) {
        const issue = schemaMismatch(schema.properties[key], item, `${path}.${key}`);
        if (issue) return issue;
      }
      break;
    case 'array':
      if (!Array.isArray(value) || value.length > schema.maxItems) return mismatch();
      for (const [index, item] of value.entries()) {
        const issue = schemaMismatch(schema.items, item, `${path}[${index}]`);
        if (issue) return issue;
      }
      break;
    case 'integer':
      if (!Number.isInteger(value) || value < schema.minimum || value > schema.maximum) return mismatch();
      break;
    case 'string': {
      if (typeof value !== 'string') return mismatch();
      const length = [...value].length;
      if ((schema.minLength && !value.trim()) || length > (schema.maxLength ?? Infinity) || length < (schema.minLength ?? 0) ||
          (schema.enum && !schema.enum.includes(value)) || (schema.pattern && !new RegExp(schema.pattern).test(value))) return mismatch();
      break;
    }
  }
  return null;
}

export function schemaIssue(schema, value, path = '$') {
  return schemaMismatch(schema, value, path)?.path ?? null;
}

export function spriteReferences(scene) {
  return [...new Set([scene.backgroundSprite, scene.player.sprite, ...scene.entities.map((entity) => entity.sprite)].filter(Boolean))];
}

export function validateScene(scene, allowedSprites, plannedKind) {
  const issue = schemaIssue(sceneSchema, scene);
  if (issue) return `Invalid or missing field at ${issue}.`;
  const { grid, player, entities, rules } = scene;
  const key = ({ x, y }) => y * grid.width + x;
  const inside = ({ x, y }) => x >= 0 && x < grid.width && y >= 0 && y < grid.height;
  const points = [...grid.walls, player, ...entities];
  if (!points.every(inside)) return 'Put every wall, player and entity inside the grid.';
  if (new Set(points.map(key)).size !== points.length) return 'Walls, player and entities must occupy distinct cells.';
  if (new Set(entities.map(({ id }) => id)).size !== entities.length) return 'Entity IDs must be unique.';
  if (spriteReferences(scene).some((path) => !allowedSprites.includes(path))) return 'Use only the supplied sprite paths.';
  const { kind, target } = rules.win;
  if ((plannedKind && plannedKind !== kind) || ((kind === 'collect') !== (target !== undefined))) return 'Match the planned win kind and use target only for collect.';
  if (kind === 'survive' && !rules.timeLimitSec) return 'Survive requires timeLimitSec.';
  const walls = new Set(grid.walls.map(key));
  const reached = new Set([key(player)]);
  const queue = [player];
  for (let index = 0; index < queue.length; index++) {
    const { x, y } = queue[index];
    for (const next of [{ x: x + 1, y }, { x: x - 1, y }, { x, y: y + 1 }, { x, y: y - 1 }]) {
      const cell = key(next);
      if (!inside(next) || walls.has(cell) || reached.has(cell)) continue;
      reached.add(cell);
      queue.push(next);
    }
  }
  const reachable = (type) => entities.filter((entity) => entity.type === type && reached.has(key(entity))).length;
  if (kind === 'collect' && reachable('collectible') < target) return 'The player must be able to reach enough collectibles.';
  if (kind === 'reachExit' && !reachable('exit')) return 'The player must be able to reach an exit.';
  if (kind === 'survive' && !reachable('chaser')) return 'Survive requires a reachable chaser.';
  return null;
}
