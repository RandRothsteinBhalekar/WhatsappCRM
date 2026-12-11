import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendMediaMessage } from "./meta-api";

// Capture the JSON body each helper POSTs to Meta so we can assert the
// exact payload shape per media kind without hitting the network.
interface CapturedBody {
  type?: string;
  image?: Record<string, unknown>;
  video?: Record<string, unknown>;
  document?: Record<string, unknown>;
  audio?: Record<string, unknown>;
}
let captured: CapturedBody | null = null;

function okFetch() {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    captured = init?.body ? (JSON.parse(init.body as string) as CapturedBody) : null;
    return {
      ok: true,
      json: async () => ({ messages: [{ id: "wamid.TEST" }] }),
    } as Response;
  });
}

const BASE = {
  phoneNumberId: "test-phone",
  accessToken: "test-token",
  to: "1234567890",
  link: "https://cdn.example.com/file",
} as const;

describe("sendMediaMessage — payload shape", () => {
  beforeEach(() => {
    captured = null;
    vi.stubGlobal("fetch", okFetch());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends image with a caption and no filename", async () => {
    await sendMediaMessage({ ...BASE, kind: "image", caption: "hello", filename: "x.png" });
    expect(captured?.type).toBe("image");
    expect(captured?.image).toEqual({ link: BASE.link, caption: "hello" });
    expect(captured?.image?.filename).toBeUndefined();
  });

  it("sends document with both caption and filename", async () => {
    await sendMediaMessage({
      ...BASE,
      kind: "document",
      caption: "invoice",
      filename: "invoice.pdf",
    });
    expect(captured?.type).toBe("document");
    expect(captured?.document).toEqual({
      link: BASE.link,
      caption: "invoice",
      filename: "invoice.pdf",
    });
  });

  it("sends audio with NO caption and NO filename (Meta rejects both)", async () => {
    await sendMediaMessage({
      ...BASE,
      kind: "audio",
      caption: "should be dropped",
      filename: "voice.ogg",
    });
    expect(captured?.type).toBe("audio");
    expect(captured?.audio).toEqual({ link: BASE.link });
  });

  it("throws when no link is provided", async () => {
    await expect(
      sendMediaMessage({ ...BASE, link: "", kind: "image" }),
    ).rejects.toThrow(/requires a link/);
  });

  it("sends an uploaded media id and does not include a link", async () => {
    await sendMediaMessage({
      ...BASE,
      kind: "image",
      mediaId: "media-1",
      caption: "Gridline",
    });
    expect(captured?.type).toBe("image");
    expect(captured?.image).toEqual({ id: "media-1", caption: "Gridline" });
    expect(captured?.image?.link).toBeUndefined();
  });
});

describe("sendMediaMessage — link encoding", () => {
  beforeEach(() => {
    captured = null;
    vi.stubGlobal("fetch", okFetch());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("percent-encodes a raw en dash in the filename", async () => {
    await sendMediaMessage({
      ...BASE,
      kind: "image",
      link: "https://bajajhomeandliving.com.au/wp-content/uploads/2025/09/Olive-Grove-Comforter-–-Meadow-Green-1.png",
    });
    expect(captured?.image?.link).toBe(
      "https://bajajhomeandliving.com.au/wp-content/uploads/2025/09/Olive-Grove-Comforter-%E2%80%93-Meadow-Green-1.png",
    );
  });

  it("leaves an already-encoded URL unchanged", async () => {
    const encoded =
      "https://bajajhomeandliving.com.au/wp-content/uploads/2025/09/Olive-Grove-Comforter-%E2%80%93-Meadow-Green-1.png";
    await sendMediaMessage({ ...BASE, kind: "image", link: encoded });
    expect(captured?.image?.link).toBe(encoded);
    expect(String(captured?.image?.link)).not.toContain("%25");
  });

  it("turns a space into %20", async () => {
    await sendMediaMessage({
      ...BASE,
      kind: "image",
      link: "https://cdn.example.com/My Product 1.jpg",
    });
    expect(captured?.image?.link).toBe("https://cdn.example.com/My%20Product%201.jpg");
  });
});
