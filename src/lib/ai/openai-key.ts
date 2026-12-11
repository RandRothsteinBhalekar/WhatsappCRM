import type { SupabaseClient } from '@/lib/db/supabase-types'
import { decrypt } from '@/lib/whatsapp/encryption'
import { normalizeOpenAiCompatibleBaseUrl } from './providers/openai-compatible'
import type { AiConfig, AiProvider } from './types'

export interface OpenAiCompatibleEndpoint {
  apiKey: string
  /** Base ending in `/v1` (no `/chat/completions`). */
  baseUrl: string
}

/**
 * Pick an OpenAI-compatible key for Whisper / embeddings-style calls.
 * Prefers the chat key when the provider is OpenAI or OpenAI-compatible;
 * otherwise falls back to the embeddings key (always OpenAI-shaped).
 */
export function openAiEndpointFromConfig(
  config: Pick<AiConfig, 'provider' | 'apiKey' | 'baseUrl' | 'embeddingsApiKey'>,
): OpenAiCompatibleEndpoint | null {
  if (config.provider === 'openai') {
    return { apiKey: config.apiKey, baseUrl: 'https://api.openai.com/v1' }
  }
  if (config.provider === 'openai_compatible' && config.baseUrl) {
    try {
      const chatUrl = normalizeOpenAiCompatibleBaseUrl(config.baseUrl)
      const baseUrl = chatUrl.replace(/\/chat\/completions\/?$/i, '')
      return { apiKey: config.apiKey, baseUrl }
    } catch {
      return null
    }
  }
  if (config.embeddingsApiKey) {
    return {
      apiKey: config.embeddingsApiKey,
      baseUrl: 'https://api.openai.com/v1',
    }
  }
  return null
}

/**
 * Load keys for media enrichment even when the AI master switch is off —
 * transcripts still belong in the inbox.
 */
export async function loadOpenAiEndpoint(
  db: SupabaseClient,
  accountId: string,
): Promise<OpenAiCompatibleEndpoint | null> {
  const { data, error } = await db
    .from('ai_configs')
    .select('provider, api_key, base_url, embeddings_api_key')
    .eq('account_id', accountId)
    .maybeSingle()
  if (error || !data?.api_key) return null

  const row = data as {
    provider: AiProvider
    api_key: string
    base_url: string | null
    embeddings_api_key: string | null
  }

  let embeddingsApiKey: string | null = null
  if (row.embeddings_api_key) {
    try {
      embeddingsApiKey = decrypt(row.embeddings_api_key)
    } catch {
      embeddingsApiKey = null
    }
  }

  try {
    return openAiEndpointFromConfig({
      provider: row.provider,
      apiKey: decrypt(row.api_key),
      baseUrl: row.base_url,
      embeddingsApiKey,
    })
  } catch {
    return null
  }
}
