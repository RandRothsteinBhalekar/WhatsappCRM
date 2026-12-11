import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  localMediaPathFromUrl,
  loadInboundMediaBytes,
} from './load-inbound-media-bytes'

vi.mock('@/lib/whatsapp/meta-api', () => ({
  getMediaUrl: vi.fn(async () => {
    throw new Error('Meta timeout')
  }),
  downloadMedia: vi.fn(),
  META_MEDIA_TIMEOUT_MS: 10_000,
}))

describe('localMediaPathFromUrl', () => {
  it('resolves relative /api/media URLs under MEDIA_ROOT', () => {
    const resolved = localMediaPathFromUrl(
      '/api/media/chat-media/account-1/inbound/photo.jpg',
    )
    expect(resolved).toBe(
      path.join(
        process.cwd(),
        'data',
        'media',
        'chat-media',
        'account-1',
        'inbound',
        'photo.jpg',
      ),
    )
  })

  it('resolves absolute site URLs to the same local path', () => {
    const resolved = localMediaPathFromUrl(
      'https://example.ngrok-free.dev/api/media/chat-media/a/inbound/x.ogg',
    )
    expect(resolved).toBe(
      path.join(process.cwd(), 'data', 'media', 'chat-media', 'a', 'inbound', 'x.ogg'),
    )
  })

  it('rejects path traversal and unknown buckets', () => {
    expect(
      localMediaPathFromUrl('/api/media/chat-media/../secrets.txt'),
    ).toBeNull()
    expect(localMediaPathFromUrl('/api/media/other/file.jpg')).toBeNull()
    expect(localMediaPathFromUrl('/api/whatsapp/media/123')).toBeNull()
  })

  it('loads bytes from a real mirrored chat-media file when present', async () => {
    const sample = path.join(
      process.cwd(),
      'data',
      'media',
      'chat-media',
      'account-b327a7e2-0784-4549-8360-a518a5f65663',
      'inbound',
      '4525288047784961-image-1796032949.jpg',
    )
    if (!fs.existsSync(sample)) return
    const loaded = await loadInboundMediaBytes({
      mediaUrl:
        '/api/media/chat-media/account-b327a7e2-0784-4549-8360-a518a5f65663/inbound/4525288047784961-image-1796032949.jpg',
      mimeType: 'image/jpeg',
    })
    expect(loaded?.buffer.length).toBeGreaterThan(1000)
  })

  it('decodes a data URL without calling Meta', async () => {
    const loaded = await loadInboundMediaBytes({
      mediaUrl: 'data:image/png;base64,aGVsbG8=',
      mimeType: 'image/jpeg',
      metaMediaId: 'should-not-be-used',
      accessToken: 'tok',
    })
    expect(loaded?.mimeType).toBe('image/png')
    expect(loaded?.buffer.toString('utf8')).toBe('hello')
  })

  it('returns null when Meta media download fails instead of hanging', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const loaded = await loadInboundMediaBytes({
      mediaUrl: null,
      mimeType: 'image/jpeg',
      metaMediaId: 'mid-1',
      accessToken: 'tok',
      timeoutMs: 100,
    })
    expect(loaded).toBeNull()
    warn.mockRestore()
  })
})


