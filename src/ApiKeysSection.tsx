import { useEffect, useState } from 'react'
import { HugeiconsIcon } from '@hugeicons/react'
import { Copy01Icon, Delete02Icon, Key01Icon, Tick02Icon } from '@hugeicons-pro/core-stroke-rounded'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { formatDate, formatRelativeTime } from '@/lib/candidates'
import { createApiKey, deleteApiKey, fetchApiKeys, type AdminUser, type ApiKey } from '@/lib/admin'

// Admin → Users → a user: API keys an agent uses to call the MCP endpoint as
// this user. A new key is shown once, together with a ready-to-paste config.
export default function ApiKeysSection({ user }: { user: AdminUser }) {
  const [keys, setKeys] = useState<ApiKey[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [created, setCreated] = useState<{ key: string; name: string } | null>(null)
  const [copied, setCopied] = useState<'key' | 'config' | null>(null)

  const mcpUrl = `${window.location.origin}/api/mcp`
  const canManageLeave = user.is_admin === 1 || user.permissions.manage_leave

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setCreated(null)
    setName('')
    fetchApiKeys(user.id)
      .then((k) => !cancelled && setKeys(k))
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : 'Failed to load API keys'))
      .finally(() => !cancelled && setLoading(false))
    return () => {
      cancelled = true
    }
  }, [user.id])

  async function create() {
    if (busy) return
    const label = name.trim()
    if (!label) return setError('Give the key a name, e.g. "Leave agent"')
    setBusy(true)
    setError(null)
    try {
      const { key, apiKey } = await createApiKey(user.id, label)
      setKeys((k) => [apiKey, ...k])
      setCreated({ key, name: apiKey.name })
      setName('')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to create API key')
    } finally {
      setBusy(false)
    }
  }

  async function revoke(k: ApiKey) {
    if (!window.confirm(`Revoke "${k.name}"? Agents using it stop working immediately.`)) return
    setError(null)
    try {
      await deleteApiKey(user.id, k.id)
      setKeys((list) => list.filter((x) => x.id !== k.id))
      // Don't keep offering a just-created key that is now revoked.
      if (created && k.prefix === created.key.slice(0, k.prefix.length)) setCreated(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to revoke API key')
    }
  }

  const config = created
    ? JSON.stringify(
        { type: 'http', url: mcpUrl, headers: { Authorization: `Bearer ${created.key}` } },
        null,
        2,
      )
    : ''

  async function copy(what: 'key' | 'config', text: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(what)
      window.setTimeout(() => setCopied((c) => (c === what ? null : c)), 1500)
    } catch {
      setError('Copy failed; select the text and copy it by hand')
    }
  }

  return (
    <div className="space-y-2 pt-1">
      <Label className="flex items-center gap-1.5">
        <HugeiconsIcon icon={Key01Icon} className="size-4" /> MCP API keys
      </Label>
      <p className="text-xs text-muted-foreground">
        An agent uses a key to reach the leave tools at <code className="break-all">{mcpUrl}</code> as{' '}
        {user.full_name}. Keys work only there, not in the dashboard.
      </p>
      {user.is_active !== 1 && (
        <p className="text-xs text-amber-600">This user is inactive, so their keys are refused.</p>
      )}
      {!canManageLeave && (
        <p className="text-xs text-amber-600">
          This user can't manage leave, so a key would be refused until that capability is granted.
        </p>
      )}

      {created && (
        <Alert>
          <AlertDescription className="space-y-2">
            <p className="font-medium text-foreground">
              Key “{created.name}” created for {user.full_name}. Copy it now: it won't be shown again.
            </p>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 break-all rounded bg-muted px-2 py-1 text-xs">{created.key}</code>
              <Button size="sm" variant="outline" onClick={() => copy('key', created.key)} aria-label="Copy API key">
                <HugeiconsIcon icon={copied === 'key' ? Tick02Icon : Copy01Icon} className="size-4" />
              </Button>
            </div>
            <p className="text-xs">MCP config for the agent:</p>
            <pre className="overflow-x-auto rounded bg-muted p-2 text-xs">{config}</pre>
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="outline" onClick={() => copy('config', config)}>
                <HugeiconsIcon icon={copied === 'config' ? Tick02Icon : Copy01Icon} className="mr-1.5 size-4" />
                Copy config
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setCreated(null)}>
                Done
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {loading ? (
        <p className="text-xs text-muted-foreground">Loading keys…</p>
      ) : keys.length === 0 ? (
        <p className="text-xs text-muted-foreground">No keys yet.</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {keys.map((k) => (
            <li key={k.id} className="flex items-center gap-3 px-3 py-2">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{k.name}</span>
                <span className="block truncate text-xs text-muted-foreground" title={formatDate(k.created_at)}>
                  {k.prefix}… · created {formatRelativeTime(k.created_at)}
                  {k.created_by ? ` by @${k.created_by}` : ''} ·{' '}
                  {k.last_used_at ? `used ${formatRelativeTime(k.last_used_at)}` : 'never used'}
                </span>
              </span>
              <Button size="sm" variant="ghost" onClick={() => revoke(k)} aria-label={`Revoke ${k.name}`}>
                <HugeiconsIcon icon={Delete02Icon} className="size-4" />
              </Button>
            </li>
          ))}
        </ul>
      )}

      <Label htmlFor={`api-key-name-${user.id}`} className="sr-only">
        New key name
      </Label>
      <div className="flex gap-2">
        <Input
          id={`api-key-name-${user.id}`}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && void create()}
          placeholder="Key name, e.g. Leave agent"
          maxLength={80}
        />
        <Button onClick={create} disabled={busy} variant="outline">
          <HugeiconsIcon icon={Key01Icon} className="mr-1.5 size-4" />
          {busy ? 'Creating…' : 'Create key'}
        </Button>
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </div>
  )
}
