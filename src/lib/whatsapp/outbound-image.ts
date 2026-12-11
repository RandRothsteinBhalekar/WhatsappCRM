import { isDeliverableUrl } from '@/lib/webhooks/ssrf';
import {
  sendMediaMessage,
  uploadWhatsAppMedia,
  type SendMediaMessageArgs,
} from '@/lib/whatsapp/meta-api';

/**
 * WhatsApp image ceiling. Larger files are left as a link send; Meta
 * rejects them either way.
 */
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;

/**
 * Send media, uploading images to WhatsApp first.
 *
 * A link send makes Meta download the file itself. Some store CDNs never
 * answer those fetchers, and the message then fails with 131053 ("did not
 * respond back in time"). The photo still shows in the inbox, because the
 * browser can load the URL, and never arrives on the customer's phone.
 * Uploading the bytes from here and sending the media id skips that fetch.
 *
 * Video, audio, and documents still go out by link. If the image cannot
 * be fetched or uploaded, the link send is the fallback.
 */
export async function sendOutboundMedia(
  args: SendMediaMessageArgs
): Promise<{ messageId: string }> {
  if (args.kind === 'image' && args.link && !args.mediaId) {
    const mediaId = await uploadImageFromLink({
      phoneNumberId: args.phoneNumberId,
      accessToken: args.accessToken,
      link: args.link,
    });
    if (mediaId) return sendMediaMessage({ ...args, mediaId });
  }
  return sendMediaMessage(args);
}

async function uploadImageFromLink(args: {
  phoneNumberId: string;
  accessToken: string;
  link: string;
}): Promise<string | null> {
  try {
    if (!(await isDeliverableUrl(args.link))) {
      console.warn(
        '[whatsapp] image URL is not publicly fetchable; sending the link instead'
      );
      return null;
    }
    const response = await fetch(args.link, {
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.status >= 300 && response.status < 400) {
      console.warn('[whatsapp] image URL redirected; sending the link instead');
      return null;
    }
    if (!response.ok) {
      console.warn(
        `[whatsapp] image URL returned ${response.status}; sending the link instead`
      );
      return null;
    }
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > IMAGE_MAX_BYTES) {
      console.warn('[whatsapp] image is over 5 MB; sending the link instead');
      return null;
    }
    const bytes = await readCapped(response, IMAGE_MAX_BYTES);
    if (!bytes) {
      console.warn(
        '[whatsapp] image is empty or over 5 MB; sending the link instead'
      );
      return null;
    }
    const mime = detectImageMime(response.headers.get('content-type'), bytes);
    if (!mime) {
      console.warn(
        '[whatsapp] image is not JPEG or PNG; sending the link instead'
      );
      return null;
    }
    const filename = mime === 'image/png' ? 'image.png' : 'image.jpg';
    const uploaded = await uploadWhatsAppMedia({
      phoneNumberId: args.phoneNumberId,
      accessToken: args.accessToken,
      bytes,
      mimeType: mime,
      filename,
    });
    return uploaded.id;
  } catch (err) {
    console.warn(
      '[whatsapp] image upload failed; sending the link instead:',
      err instanceof Error ? err.message : err
    );
    return null;
  }
}

async function readCapped(
  response: Response,
  max: number
): Promise<Buffer | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  if (total === 0) return null;
  return Buffer.concat(chunks);
}

function detectImageMime(
  contentType: string | null,
  bytes: Buffer
): 'image/jpeg' | 'image/png' | null {
  const header = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (header === 'image/png') return 'image/png';
  if (header === 'image/jpeg' || header === 'image/jpg') return 'image/jpeg';
  if (isPng(bytes)) return 'image/png';
  if (isJpeg(bytes)) return 'image/jpeg';
  return null;
}

function isPng(bytes: Buffer): boolean {
  return bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_MAGIC);
}

function isJpeg(bytes: Buffer): boolean {
  return (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  );
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
