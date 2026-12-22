'use server'

import { apiRequest } from '@/lib/api'
import { ApiError, NetworkError } from '@/lib/apiErrors'

export type AudibleMarketplace = {
  code: string
  domain: string
  marketplaceId: string
}

export type AudibleSyncResult = {
  pulled: number
  pushed: number
  skipped: number
  unmatched: number
  failed: number
  error?: string
  at?: number
}

export type AudibleLinkedAccount = {
  id: string
  label: string
  marketplace: string
  enabled: boolean
  lastSyncAt: number | null
  lastResult: AudibleSyncResult | null
}

export type AudibleStatus = {
  connected: boolean
  enabled: boolean
  intervalMinutes: number
  pullTimeoutSeconds: number
  lastSyncAt: number | null
  lastResult: AudibleSyncResult | null
  accounts: AudibleLinkedAccount[]
  marketplaces: AudibleMarketplace[]
}

export type AudibleConnectStart = {
  loginUrl: string
  expiresAt: number
}

export type AudibleResult<T> = { ok: true; data: T } | { ok: false; error: string }

function failure(error: unknown): AudibleResult<never> {
  if (error instanceof ApiError || error instanceof NetworkError) {
    return { ok: false, error: error.message }
  }
  return { ok: false, error: '' }
}

export async function getAudibleStatus(): Promise<AudibleResult<AudibleStatus>> {
  try {
    return { ok: true, data: await apiRequest<AudibleStatus>('/api/me/audible') }
  } catch (error) {
    return failure(error)
  }
}

export async function startAudibleLogin(marketplace: string, label?: string): Promise<AudibleResult<AudibleConnectStart>> {
  try {
    return {
      ok: true,
      data: await apiRequest<AudibleConnectStart>('/api/me/audible/connect', {
        method: 'POST',
        body: JSON.stringify({ marketplace, label })
      })
    }
  } catch (error) {
    return failure(error)
  }
}

export async function completeAudibleLogin(redirectUrl: string, label?: string): Promise<AudibleResult<AudibleStatus>> {
  try {
    return {
      ok: true,
      data: await apiRequest<AudibleStatus>('/api/me/audible/complete', {
        method: 'POST',
        body: JSON.stringify({ redirectUrl, label })
      })
    }
  } catch (error) {
    return failure(error)
  }
}

export async function updateAudibleSettings(patch: {
  enabled?: boolean
  intervalMinutes?: number
  pullTimeoutSeconds?: number
}): Promise<AudibleResult<AudibleStatus>> {
  try {
    return {
      ok: true,
      data: await apiRequest<AudibleStatus>('/api/me/audible', {
        method: 'PATCH',
        body: JSON.stringify(patch)
      })
    }
  } catch (error) {
    return failure(error)
  }
}

export async function updateAudibleAccount(accountId: string, patch: { label?: string; enabled?: boolean }): Promise<AudibleResult<AudibleStatus>> {
  try {
    return {
      ok: true,
      data: await apiRequest<AudibleStatus>(`/api/me/audible/accounts/${accountId}`, {
        method: 'PATCH',
        body: JSON.stringify(patch)
      })
    }
  } catch (error) {
    return failure(error)
  }
}

export async function syncAudibleNow(accountId?: string): Promise<AudibleResult<AudibleSyncResult>> {
  try {
    return {
      ok: true,
      data: await apiRequest<AudibleSyncResult>('/api/me/audible/sync', {
        method: 'POST',
        body: JSON.stringify(accountId ? { accountId } : {})
      })
    }
  } catch (error) {
    return failure(error)
  }
}

export async function disconnectAudibleAccount(accountId: string): Promise<AudibleResult<AudibleStatus>> {
  try {
    return { ok: true, data: await apiRequest<AudibleStatus>(`/api/me/audible/accounts/${accountId}`, { method: 'DELETE' }) }
  } catch (error) {
    return failure(error)
  }
}

export async function disconnectAudible(): Promise<AudibleResult<AudibleStatus>> {
  try {
    return { ok: true, data: await apiRequest<AudibleStatus>('/api/me/audible', { method: 'DELETE' }) }
  } catch (error) {
    return failure(error)
  }
}
