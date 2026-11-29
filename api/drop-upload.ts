// Vercel Node.js Function: issues tightly scoped client upload tokens for direct browser -> private Vercel Blob
// uploads of zero-knowledge encrypted drops (bypasses the 4.5 MB Function body cap, supports up to 100 MB).
import { handleUpload, type HandleUploadBody } from '@vercel/blob/client';

const DROP_PAYLOAD_PATH_RE = /^drops\/[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}\/payload\.hkd$/;
const MAX_ENCRYPTED_BYTES = 105 * 1024 * 1024; // 100 MB plaintext + AEAD chunk/manifest overhead

export async function POST(request: Request): Promise<Response> {
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    return Response.json({ error: 'storage-unconfigured' }, { status: 503 });
  }

  try {
    const body = (await request.json()) as HandleUploadBody;
    const jsonResponse = await handleUpload({
      body,
      request,
      onBeforeGenerateToken: async (pathname) => {
        if (!DROP_PAYLOAD_PATH_RE.test(pathname)) {
          throw new Error('Invalid drop payload path');
        }
        return {
          allowedContentTypes: ['application/octet-stream'],
          maximumSizeInBytes: MAX_ENCRYPTED_BYTES,
          addRandomSuffix: false,
          allowOverwrite: false,
          ttlDays: 1,
          validUntil: Date.now() + 15 * 60 * 1000,
        };
      },
      onUploadCompleted: async () => {
        // Metadata registration happens explicitly via POST /api/drop after upload finishes.
      },
    });
    return Response.json(jsonResponse);
  } catch (err) {
    console.error('[api/drop-upload] Upload token error:', err instanceof Error ? err.message : String(err));
    return Response.json(
      { error: err instanceof Error ? err.message : 'upload-rejected' },
      { status: 400 },
    );
  }
}
