import sharp from 'sharp';
import { ApiError, sha256 } from './http.js';

export const rawLimit = 5 * 1024 * 1024;
export const pngLimit = 4 * 1024 * 1024;
const pixelLimit = 4_000_000;
const edgeLimit = 1024;
const pngMagic = Buffer.from('89504e470d0a1a0a', 'hex');
const jpegMagic = Buffer.from('ffd8ff', 'hex');

export async function normalizeImage(bytes, mimeType) {
  const png = mimeType === 'image/png';
  const magic = png ? pngMagic : jpegMagic;
  const invalid = new ApiError(422, 'INVALID_IMAGE', 'Use a valid single-frame PNG or JPEG with at most 4,000,000 pixels.');
  if (!bytes.subarray(0, magic.length).equals(magic)) throw invalid;
  let result;
  try {
    const image = sharp(bytes, { failOn: 'warning', limitInputPixels: pixelLimit });
    const metadata = await image.metadata();
    if (metadata.format !== (png ? 'png' : 'jpeg') || (metadata.pages ?? 1) !== 1 ||
        !metadata.width || !metadata.height || metadata.width * metadata.height > pixelLimit) throw invalid;
    result = await image.rotate().resize(edgeLimit, edgeLimit, { fit: 'inside', withoutEnlargement: true })
      .toColourspace('srgb').png().toBuffer({ resolveWithObject: true });
  } catch {
    throw invalid;
  }
  const { data, info: { width, height } } = result;
  if (data.length > pngLimit) throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Normalized PNG exceeds 4 MiB.');
  return { bytes: data, width, height, size: data.length, sha256: sha256(data) };
}
