/**
 * GET /api/account/orders/:id/photo?key=... — a meter photo from the
 * customer's own order.
 *
 * The bucket is private. The key in the query string only says which photo
 * is wanted; the row that ties it to an order this user owns is what allows
 * it to be served, and that row's key is the one read from storage.
 */

import { fail, currentUser } from '../../../../_shared/lib.js';

// The stored type came from whoever uploaded the file. Anything that is not
// one of these is handed over as a download, never rendered on our origin.
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];

export async function onRequestGet({ request, env, params }) {
  const user = await currentUser(request, env.DB);
  if (!user) return fail('Not signed in', 401);

  const key = new URL(request.url).searchParams.get('key');
  if (!key) return fail('Expected a key');

  const photo = await env.DB
    .prepare(
      `SELECT p.r2_key FROM meter_photos p
         JOIN orders o ON o.id = p.order_id
        WHERE p.r2_key = ? AND o.id = ? AND o.user_id = ?`
    )
    .bind(key, params.id, user.id)
    .first();
  if (!photo) return fail('Not found', 404);

  if (!env.PHOTOS) return fail('Photo storage is not configured', 503);
  const object = await env.PHOTOS.get(photo.r2_key);
  if (!object) return fail('Not found', 404);

  const stored = new Headers();
  object.writeHttpMetadata(stored);
  const type = (stored.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  const isImage = IMAGE_TYPES.includes(type);

  const headers = new Headers({
    'content-type': isImage ? type : 'application/octet-stream',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'cache-control': 'private, max-age=3600',
    etag: object.httpEtag,
  });
  if (!isImage) headers.set('content-disposition', 'attachment');
  return new Response(object.body, { headers });
}
