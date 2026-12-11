import { NextResponse } from "next/server";
import fs from "node:fs/promises";
import path from "node:path";

function mediaRoot() {
  return process.env.MEDIA_ROOT || path.join(process.cwd(), "data", "media");
}

const BUCKETS = new Set(["avatars", "chat-media", "flow-media"]);

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
  // WhatsApp voice notes are Opus in an Ogg container — browsers need the
  // codecs hint (and Content-Length / Range) to report duration instead of 0:00.
  ".ogg": "audio/ogg; codecs=opus",
  ".opus": "audio/ogg; codecs=opus",
  ".pdf": "application/pdf",
  ".bin": "application/octet-stream",
};

function parseRange(
  header: string | null,
  size: number,
): { start: number; end: number } | null {
  if (!header || !header.startsWith("bytes=")) return null;
  const [rawStart, rawEnd] = header.slice("bytes=".length).split("-", 2);
  const start = rawStart === "" ? NaN : Number(rawStart);
  const end = rawEnd === "" ? size - 1 : Number(rawEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) {
    return null;
  }
  return { start, end: Math.min(end, size - 1) };
}

/**
 * Serve durable media from MEDIA_ROOT.
 * URL shape: `/api/media/{bucket}/...object/path`
 * (single catch-all — nested `[bucket]/[...path]` did not register under
 * Next 16 Turbopack and returned HTML 404s).
 */
export async function GET(
  request: Request,
  ctx: { params: Promise<{ path: string[] }> },
) {
  const { path: segments } = await ctx.params;
  if (!segments || segments.length < 2) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const [bucket, ...parts] = segments;
  if (!BUCKETS.has(bucket)) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const objectPath = parts.map(decodeURIComponent).join("/");
  if (!objectPath || objectPath.includes("..")) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const filePath = path.join(mediaRoot(), bucket, objectPath);
  try {
    const data = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME[ext] || "application/octet-stream";
    const size = data.byteLength;
    const range = parseRange(request.headers.get("range"), size);

    if (range) {
      const { start, end } = range;
      const chunk = data.subarray(start, end + 1);
      return new NextResponse(chunk, {
        status: 206,
        headers: {
          "Content-Type": contentType,
          "Content-Length": String(chunk.byteLength),
          "Content-Range": `bytes ${start}-${end}/${size}`,
          "Accept-Ranges": "bytes",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      });
    }

    return new NextResponse(data, {
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(size),
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=31536000, immutable",
      },
    });
  } catch {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
}
