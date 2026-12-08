import { sceneSchema, schemaMismatch, specSchema } from './web/scene-contract.js';

const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const choice = (...values) => ({ type: 'string', enum: values });
const object = (properties, optional = []) => ({ type: 'object', properties,
  required: Object.keys(properties).filter((key) => !optional.includes(key)), additionalProperties: false });
const diagnostic = (kind, { path, expected, actual }) => `Invalid ${kind} at ${path}: expected ${expected}; got ${actual}.`;

export function plannerSchema(assetIds) {
  const { assetPlan, ...fields } = specSchema.properties;
  const items = object({ ...assetPlan.items.properties, artifactId: assetIds.length ? choice(...assetIds) : { type: 'string' } });
  return object({ ...fields, assetPlan: { ...assetPlan, maxItems: Math.min(assetPlan.maxItems, assetIds.length), items } });
}

export function validatePlan(plan, assetIds) {
  const issue = schemaMismatch(specSchema, plan);
  if (issue) return diagnostic('plan', issue);
  if (new Set(plan.tags).size !== plan.tags.length) {
    return `Invalid plan at $.tags: expected an array of unique strings; got ${plan.tags.length} items with duplicates.`;
  }
  const assigned = new Set();
  const roles = new Set();
  for (const [index, { artifactId, role }] of plan.assetPlan.entries()) {
    const path = `$.assetPlan[${index}]`;
    if (!assetIds.includes(artifactId)) return `Invalid plan at ${path}.artifactId: expected a selected upload ID; got an unselected string (${artifactId.length} characters).`;
    if (assigned.has(artifactId)) return `Invalid plan at ${path}.artifactId: expected a unique selected upload ID; got an upload assigned more than one role or repeated.`;
    if (roles.has(role)) return `Invalid plan at ${path}.role: expected a unique role string; got the same ${role} role more than once.`;
    assigned.add(artifactId);
    roles.add(role);
  }
  return null;
}

const groups = [['collectible', 'collectibles'], ['chaser', 'chasers'], ['exit', 'exits']];
const assetFields = ['backgroundAsset', 'playerAsset', ...groups.map(([type]) => `${type}Asset`)];
const assetPath = (id) => `assets/${id}.png`;

// The model selects game settings. Trusted code owns coordinates and sprite paths.
export function compactSceneSchema(allowedSprites, kind) {
  const slots = choice('none', ...allowedSprites.map((_, index) => String(index + 1)));
  return object({
    winKind: choice(kind), ...(kind === 'collect' && { target: integer(1, 16) }),
    width: integer(8, 16), height: integer(8, 16), wallRows: integer(0, 3),
    collectibles: integer(kind === 'collect' ? 1 : 0, 16),
    chasers: integer(kind === 'survive' ? 1 : 0, 8), exits: integer(kind === 'reachExit' ? 1 : 0, 4),
    playerSpeed: integer(1, 6), health: integer(1, 5), enemySpeed: integer(1, 6),
    timeLimitSec: integer(10, 180), palette: sceneSchema.properties.palette,
    ...(allowedSprites.length && Object.fromEntries(assetFields.map((key) => [key, slots]))),
  }, kind === 'survive' ? [] : ['timeLimitSec']);
}

// The validated plan reserves both the role and its upload. A role covers one
// logical slot, so all entities of the same type share a sprite and one PNG.
function applyAssetPlan(scene, design, allowedSprites, assetPlan) {
  const planned = new Map(assetPlan.map(({ artifactId, role }) => [role, assetPath(artifactId)]));
  const reserved = new Set(planned.values());
  const used = new Set();
  const roles = [
    ['background', [scene], 'backgroundSprite'],
    ['player', [scene.player], 'sprite'],
    ...groups.map(([type]) => [type, scene.entities.filter((entity) => entity.type === type), 'sprite']),
  ];
  for (const [role, targets, property] of roles) {
    const plannedPath = planned.get(role);
    if (!targets.length) {
      if (plannedPath) return `The planned ${role} sprite has no ${role} in the scene. Add one to use the selected upload.`;
      continue;
    }
    const directPath = allowedSprites[Number(design[`${role}Asset`]) - 1];
    const path = plannedPath ?? (reserved.has(directPath) ? undefined : directPath);
    if (!path) continue;
    if (used.has(path)) return 'A selected upload is assigned to more than one role. Use each upload in only one role.';
    used.add(path);
    for (const target of targets) target[property] = path;
  }
  if (allowedSprites.some((path) => !used.has(path))) {
    return 'Every selected upload must be used in one role. Place each unplanned upload in an unreserved role present in the scene.';
  }
  return null;
}

export function compileScene(design, allowedSprites, kind, assetPlan = []) {
  const field = schemaMismatch(compactSceneSchema(allowedSprites, kind), design);
  if (field) return { scene: null, issue: diagnostic('design', field) };
  const { width, height, wallRows, target, timeLimitSec, enemySpeed, playerSpeed, health, palette } = design;
  if (target > design.collectibles) return { scene: null, issue: 'The target cannot exceed the collectible count.' };

  // Each baffle has a gap and is separated by an open row, so all floor cells stay connected.
  const baffles = new Map(Array.from({ length: wallRows }, (_, index) => [
    Math.floor((index + 1) * height / (wallRows + 1)), index % 2 ? 0 : width - 1,
  ]));
  const walls = [];
  const floor = [];
  const spawn = { x: 0, y: 0 };
  for (let y = 0; y < height; y++) {
    for (let offset = 0; offset < width; offset++) {
      const x = y % 2 ? width - 1 - offset : offset;
      if (baffles.has(y) && x !== baffles.get(y)) walls.push({ x, y });
      else if (x || y) floor.push({ x, y });
    }
  }

  const total = groups.reduce((sum, [, count]) => sum + design[count], 0);
  const entities = [];
  for (const [type, count] of groups) {
    for (let index = 0; index < design[count]; index++) {
      const cell = Math.ceil((entities.length + 1) * floor.length / total) - 1;
      entities.push({ id: `${type}-${index + 1}`, type, ...floor[cell] });
    }
  }
  // An 8x8 board with three baffles has 42 free cells after spawn, above the maximum of 28 entities.
  const scene = {
    dslVersion: 1, grid: { width, height, walls },
    player: { ...spawn, speed: playerSpeed, health }, entities,
    rules: { win: { kind: design.winKind, ...(target !== undefined && { target }) }, enemySpeed,
      ...(timeLimitSec !== undefined && { timeLimitSec }) },
    palette,
  };
  const issue = applyAssetPlan(scene, design, allowedSprites, assetPlan);
  return { scene, issue };
}
