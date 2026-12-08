import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { ApiError } from './http.js';

const lifetime = 10 * 60_000;
const maxSnapshots = 128;
const maxEntries = 100_000;
const stale = () => new ApiError(400, 'INVALID_CURSOR', 'Refresh the collection to start from the first page.');

export function catalogPages() {
  const key = randomBytes(32);
  const snapshots = new Map();
  let entries = 0;
  const sign = (value) => createHmac('sha256', key).update(value).digest('base64url');
  function remove(id) {
    entries -= snapshots.get(id).ids.length;
    snapshots.delete(id);
  }
  function retain(snapshot) {
    const now = Date.now();
    for (const [id, saved] of snapshots) if (saved.expires <= now) remove(id);
    while (snapshots.size >= maxSnapshots || entries + snapshot.ids.length > maxEntries) {
      remove(snapshots.keys().next().value);
    }
    snapshots.set(snapshot.id, snapshot);
    entries += snapshot.ids.length;
  }
  return function page({ cursor, scope, size, orderedIds, read }) {
    let snapshot, offset = 0;
    if (cursor === undefined) {
      const ids = orderedIds(maxEntries + 1);
      if (ids.length > maxEntries) throw new ApiError(400, 'INVALID_INPUT', 'Narrow your search to browse these games.');
      snapshot = { id: randomUUID(), ids, scope, expires: Date.now() + lifetime };
    } else {
      const parsed = typeof cursor === 'string' && /^([a-f0-9-]{36})\.([1-9][0-9]{0,5})\.([\w-]{43})$/.exec(cursor);
      if (!parsed) throw stale();
      const [, id, index, signature] = parsed;
      snapshot = snapshots.get(id);
      offset = Number(index);
      if (!snapshot || snapshot.expires <= Date.now() || snapshot.scope !== scope || offset >= snapshot.ids.length ||
          signature !== sign(`${id}.${index}`)) throw stale();
    }
    const items = [];
    // Read live rows so removals never leak from the snapshot and new ranking values cannot move the boundary.
    while (offset < snapshot.ids.length) {
      const item = read(snapshot.ids[offset]);
      if (item && items.length === size) {
        if (cursor === undefined) retain(snapshot);
        const position = `${snapshot.id}.${offset}`;
        return { items, nextCursor: `${position}.${sign(position)}` };
      }
      if (item) items.push(item);
      offset++;
    }
    return { items, nextCursor: null };
  };
}
