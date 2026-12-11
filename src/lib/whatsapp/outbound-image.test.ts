import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/webhooks/ssrf', () => ({
  isDeliverableUrl: vi.fn(async () => true),
}));

import { isDeliverableUrl } from '@/lib/webhooks/ssrf';
import { sendOutboundMedia } from './outbound-image';

const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
]);

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('sendOutboundMedia', () => {
  let calls: { url: string; body: BodyInit | null | undefined }[];

  beforeEach(() => {
    calls = [];
    vi.mocked(isDeliverableUrl).mockResolvedValue(true);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), body: init?.body });
        const target = String(url);
        if (target.endsWith('/media')) return jsonResponse({ id: 'media-1' });
        if (target.endsWith('/messages'))
          return jsonResponse({ messages: [{ id: 'wamid.1' }] });
        return new Response(PNG, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const base = {
    phoneNumberId: 'pn-1',
    accessToken: 'tok',
    to: '15551212',
    kind: 'image' as const,
    link: 'https://cdn.example.com/cover.png',
    caption: 'Gridline',
  };

  it('uploads a product image and sends the media id', async () => {
    const result = await sendOutboundMedia(base);
    expect(result.messageId).toBe('wamid.1');
    const sent = calls.find((call) => call.url.endsWith('/messages'));
    expect(JSON.parse(String(sent?.body)).image).toEqual({
      id: 'media-1',
      caption: 'Gridline',
    });
    expect(calls.some((call) => call.url.endsWith('/media'))).toBe(true);
    expect(calls.some((call) => call.url === base.link)).toBe(true);
  });

  it('sends video by link without uploading', async () => {
    await sendOutboundMedia({
      ...base,
      kind: 'video',
      link: 'https://cdn.example.com/a.mp4',
    });
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0].body)).video.link).toBe(
      'https://cdn.example.com/a.mp4'
    );
  });

  it('falls back to the link when the image host is not publicly fetchable', async () => {
    vi.mocked(isDeliverableUrl).mockResolvedValue(false);
    await sendOutboundMedia(base);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0].body)).image.link).toBe(base.link);
  });

  it('falls back to the link when the download fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), body: init?.body });
        if (String(url).endsWith('/messages'))
          return jsonResponse({ messages: [{ id: 'wamid.1' }] });
        return new Response('nope', { status: 404 });
      })
    );
    await sendOutboundMedia(base);
    const sent = calls.find((call) => call.url.endsWith('/messages'));
    expect(JSON.parse(String(sent?.body)).image.link).toBe(base.link);
  });

  it('falls back to the link when Meta rejects the upload', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), body: init?.body });
        const target = String(url);
        if (target.endsWith('/media')) {
          return jsonResponse(
            { error: { message: 'upload failed', code: 100 } },
            400
          );
        }
        if (target.endsWith('/messages'))
          return jsonResponse({ messages: [{ id: 'wamid.1' }] });
        return new Response(PNG, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      })
    );
    await sendOutboundMedia(base);
    const sent = calls.find((call) => call.url.endsWith('/messages'));
    expect(JSON.parse(String(sent?.body)).image.link).toBe(base.link);
    expect(calls.some((call) => call.url.endsWith('/media'))).toBe(true);
  });
});
