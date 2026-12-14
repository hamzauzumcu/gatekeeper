// Client API for Admin → Users. All endpoints are admin-only server-side.

import { apiFetch } from './api'
import type { PermissionMap } from './permissions'

export type AdminUser = {
  id: number
  username: string
  full_name: string
  color: string | null
  is_active: number
  is_admin: number
  permissions: PermissionMap
  created_at: string
  activated_at: string | null
  last_active_at: string | null
}

// Payload for create/update. Password blank on update = keep existing.
export type AdminUserInput = {
  full_name: string
  username?: string
  password?: string
  color?: string | null
  is_active: boolean
  is_admin: boolean
  permissions: PermissionMap
}

export async function fetchAdminUsers(): Promise<AdminUser[]> {
  const res = await apiFetch('/api/admin/users')
  if (!res.ok) throw new Error('Failed to load users')
  const data = (await res.json()) as { ok: boolean; users?: AdminUser[] }
  return data.users ?? []
}

export async function createAdminUser(input: AdminUserInput): Promise<AdminUser> {
  const res = await apiFetch('/api/admin/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(serialize(input, true)),
  })
  const data = (await res.json()) as { ok: boolean; user?: AdminUser; error?: string }
  if (!res.ok || !data.ok || !data.user) throw new Error(data.error ?? 'Failed to create user')
  return data.user
}

export async function updateAdminUser(id: number, input: AdminUserInput): Promise<AdminUser> {
  const res = await apiFetch(`/api/admin/users/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(serialize(input, false)),
  })
  const data = (await res.json()) as { ok: boolean; user?: AdminUser; error?: string }
  if (!res.ok || !data.ok || !data.user) throw new Error(data.error ?? 'Failed to update user')
  return data.user
}

// Shape the input for the API. On update, only send a password when one was typed.
function serialize(input: AdminUserInput, isCreate: boolean) {
  const body: Record<string, unknown> = {
    full_name: input.full_name,
    color: input.color ?? null,
    is_active: input.is_active,
    permissions: { ...input.permissions, is_admin: input.is_admin },
  }
  if (isCreate) body.username = input.username
  if (input.password) body.password = input.password
  return body
}

// ── API keys (Admin → Users → a user). Keys work only on the MCP endpoint. ──

export type ApiKey = {
  id: number
  username: string
  name: string
  prefix: string
  created_by: string | null
  created_at: string
  last_used_at: string | null
}

// Read a JSON body without throwing on a non-JSON error page (e.g. a plain-text
// 500), so the caller shows a readable message instead of a parse error.
async function readJson<T extends { ok: boolean; error?: string }>(res: Response): Promise<T> {
  try {
    return (await res.json()) as T
  } catch {
    return { ok: false, error: `Request failed (HTTP ${res.status})` } as T
  }
}

export async function fetchApiKeys(userId: number): Promise<ApiKey[]> {
  const res = await apiFetch(`/api/admin/users/${userId}/api-keys`)
  const data = await readJson<{ ok: boolean; apiKeys?: ApiKey[]; error?: string }>(res)
  if (!res.ok || !data.ok) throw new Error(data.error ?? 'Failed to load API keys')
  return data.apiKeys ?? []
}

// Returns the plain key, which the server never shows again.
export async function createApiKey(userId: number, name: string): Promise<{ key: string; apiKey: ApiKey }> {
  const res = await apiFetch(`/api/admin/users/${userId}/api-keys`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  })
  const data = await readJson<{ ok: boolean; key?: string; apiKey?: ApiKey; error?: string }>(res)
  if (!res.ok || !data.ok || !data.key || !data.apiKey) throw new Error(data.error ?? 'Failed to create API key')
  return { key: data.key, apiKey: data.apiKey }
}

export async function deleteApiKey(userId: number, keyId: number): Promise<void> {
  const res = await apiFetch(`/api/admin/users/${userId}/api-keys/${keyId}`, { method: 'DELETE' })
  const data = await readJson<{ ok: boolean; error?: string }>(res)
  if (!res.ok || !data.ok) throw new Error(data.error ?? 'Failed to revoke API key')
}
