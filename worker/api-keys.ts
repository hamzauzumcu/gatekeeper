// API keys for agents. See migrations/0037_api_keys.sql.
//
// An admin creates a key for a user in Admin → Users; the key acts as that user
// with their current permissions (re-read on every call, so revoking a
// permission or deactivating the user takes effect at once). Keys are accepted
// only by the MCP endpoint. We store a SHA-256 hash, never the key itself.

import { toAuth, type Auth, type UserAuthRow } from './permissions'

export const API_KEY_PREFIX = 'gk_'

export type ApiKeyRow = {
  id: number
  username: string
  name: string
  prefix: string
  created_by: string | null
  created_at: string
  last_used_at: string | null
}

const MAX_NAME_LENGTH = 80
// Don't write last_used_at on every call; minute resolution is plenty.
const LAST_USED_THROTTLE_SQL = `(last_used_at IS NULL OR last_used_at < strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 minute'))`

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function randomKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24))
  const b64url = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return API_KEY_PREFIX + b64url
}

export function isApiKey(token: string): boolean {
  return token.startsWith(API_KEY_PREFIX)
}

export async function listApiKeys(db: D1Database, username: string): Promise<ApiKeyRow[]> {
  const { results } = await db
    .prepare(
      `SELECT id, username, name, prefix, created_by, created_at, last_used_at
         FROM api_keys WHERE username = ? ORDER BY created_at DESC, id DESC`,
    )
    .bind(username)
    .all<ApiKeyRow>()
  return results ?? []
}

// Create a key. The plain key is returned here and never again.
export async function createApiKey(
  db: D1Database,
  username: string,
  name: string,
  createdBy: string,
): Promise<{ ok: true; key: string; apiKey: ApiKeyRow } | { ok: false; error: string; status?: number }> {
  const label = name.trim()
  if (!label) return { ok: false, error: 'name is required' }
  if (label.length > MAX_NAME_LENGTH) return { ok: false, error: `name must be at most ${MAX_NAME_LENGTH} characters` }

  const key = randomKey()
  const prefix = key.slice(0, API_KEY_PREFIX.length + 6)
  const row = await db
    .prepare(
      `INSERT INTO api_keys (username, name, token_hash, prefix, created_by)
       VALUES (?, ?, ?, ?, ?)
       RETURNING id, username, name, prefix, created_by, created_at, last_used_at`,
    )
    .bind(username, label, await sha256Hex(key), prefix, createdBy)
    .first<ApiKeyRow>()
  if (!row) return { ok: false, error: 'failed to create key', status: 500 }
  return { ok: true, key, apiKey: row }
}

export async function deleteApiKey(db: D1Database, username: string, id: number): Promise<boolean> {
  const res = await db.prepare(`DELETE FROM api_keys WHERE id = ? AND username = ?`).bind(id, username).run()
  return (res.meta?.changes ?? 0) > 0
}

// Resolve a key to its owner's current auth state, or null for an unknown key
// or an inactive owner. Also stamps last_used_at (throttled).
export async function resolveApiKey(db: D1Database, key: string): Promise<Auth | null> {
  if (!isApiKey(key)) return null
  const hash = await sha256Hex(key)
  const row = await db
    .prepare(
      `SELECT u.id, u.username, u.full_name, u.color, u.is_admin,
              u.perm_view_applications, u.perm_view_salary, u.perm_manage_leave, u.perm_recruiting_admin,
              u.perm_view_presence
         FROM api_keys k
         JOIN users u ON u.username = k.username
        WHERE k.token_hash = ? AND u.is_active = 1`,
    )
    .bind(hash)
    .first<UserAuthRow>()
  if (!row) return null
  await db
    .prepare(`UPDATE api_keys SET last_used_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE token_hash = ? AND ${LAST_USED_THROTTLE_SQL}`)
    .bind(hash)
    .run()
  return toAuth(row)
}
