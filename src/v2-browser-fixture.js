import { iso, sha256 } from './http.js';

export function seedV2Upload(db, objects, { id, owner, png }) {
  const key = `uploads/${owner}/${id}/image.png`;
  const digest = sha256(png);
  db.prepare(`INSERT INTO artifacts
    (id,owner_id,kind,status,bucket,storage_key,original_mime,original_size,original_sha256,created_at,expires_at,mime_type,size,sha256,width,height)
    VALUES (?,?,'upload','ready','local-fixtures',?,'image/png',?,?,?,?,'image/png',?,?,8,8)`)
    .run(id, owner, key, png.length, digest, iso(), iso(Date.now() + 1_800_000), png.length, digest);
  objects.set(key, { type: 'image/png', bytes: png });
}
