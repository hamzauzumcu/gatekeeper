// MCP (Model Context Protocol) server for leave requests, so an AI agent can see
// who is off, list pending requests and approve or reject them.
//
// Transport: Streamable HTTP in its stateless form. Every JSON-RPC message is a
// POST to /api/mcp and is answered with a single application/json response; no
// SSE stream and no Mcp-Session-Id, which is all a tools-only server needs.
//
// Auth: the same Bearer session token the dashboard uses (POST /api/login issues
// one per login, and it does not expire). Every tool needs the manage_leave
// permission, and approvals are stamped with the token's user as reviewer, so an
// agent acts exactly as the person whose token it holds.

import type { Context } from 'hono'
import type { Auth } from './permissions'
import { getLeaveRequest, listLeaveRequests, reviewLeaveRequest, type LeaveRequestRow } from './leave'
import { leaveTypeLabel, resolveLeaveType } from '../shared/leave-types'
import { leaveSpan } from '../shared/leave-dates'

const SERVER_INFO = { name: 'gatekeeper-leave', version: '1.0.0' }

// Newest first. We answer with the client's version when we support it.
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']

// "Today" for the team is Istanbul time unless the caller passes a date.
const TEAM_TIME_ZONE = 'Europe/Istanbul'

type JsonRpcId = string | number | null

type JsonRpcRequest = {
  jsonrpc?: unknown
  id?: JsonRpcId
  method?: unknown
  params?: unknown
}

type ToolArgs = Record<string, unknown>

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

class ToolError extends Error {}
class UnknownToolError extends Error {}

// ── Tool definitions ─────────────────────────────────────────────────────────

const STATUS_FILTER = ['pending', 'approved', 'rejected', 'all'] as const

const TOOLS = [
  {
    name: 'list_leave_requests',
    title: 'List leave requests',
    description:
      'List leave (time-off) requests, newest submission first. Defaults to the ones waiting ' +
      'for a decision (status "pending"). Filter by employee name and by a date range the ' +
      'leave overlaps. A request with no end date covers its start plus working_days; ' +
      'requests with no valid YYYY-MM-DD start date are left out when a date filter is set.',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: STATUS_FILTER,
          description: 'Which requests to return. Default "pending".',
        },
        employee: {
          type: 'string',
          description: 'Case-insensitive part of the employee name.',
        },
        from: {
          type: 'string',
          description: 'YYYY-MM-DD. Only leave that ends on or after this date.',
        },
        to: {
          type: 'string',
          description: 'YYYY-MM-DD. Only leave that starts on or before this date.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Maximum number of requests. Default 50.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'who_is_off',
    title: 'Who is off',
    description:
      'Approved leave that covers a given day (default: today, Istanbul time). Set ' +
      'include_pending to also see requests for that day that are still waiting for a decision.',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'YYYY-MM-DD. Default today.' },
        include_pending: {
          type: 'boolean',
          description: 'Also list pending requests that cover the day. Default false.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'get_leave_request',
    title: 'Get a leave request',
    description: 'One leave request by id, with its reason and supporting document link.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer', minimum: 1, description: 'Leave request id.' } },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'approve_leave_request',
    title: 'Approve a leave request',
    description:
      'Approve a pending leave request. You are recorded as the reviewer. Fails if the ' +
      'request was already approved or rejected.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer', minimum: 1, description: 'Leave request id.' } },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'reject_leave_request',
    title: 'Reject a leave request',
    description:
      'Reject a pending leave request. You are recorded as the reviewer. Fails if the ' +
      'request was already approved or rejected.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer', minimum: 1, description: 'Leave request id.' } },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
]

// ── Helpers ──────────────────────────────────────────────────────────────────

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

function todayInTeamZone(): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone: TEAM_TIME_ZONE }).format(new Date())
}

function optionalDate(args: ToolArgs, key: string): string | null {
  const v = args[key]
  if (v === undefined || v === null || v === '') return null
  if (typeof v !== 'string' || !ISO_DATE.test(v.trim())) throw new ToolError(`${key} must be YYYY-MM-DD`)
  return v.trim()
}

// Only a real JSON number counts: Number(true) is 1 and Number([12]) is 12, and a
// malformed call must not approve or reject some other request.
function requiredId(args: ToolArgs): number {
  const id = args.id
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
    throw new ToolError('id must be a positive integer')
  }
  return id
}

function overlaps(row: LeaveRequestRow, from: string | null, to: string | null): boolean {
  if (!from && !to) return true
  // Same span the dashboard calendar draws: an explicit end date, else the start
  // plus working_days. Requests without a usable start date can't be placed.
  const span = leaveSpan(row)
  if (!span) return false
  if (from && span.end < from) return false
  if (to && span.start > to) return false
  return true
}

// The shape the agent sees: plain names, the canonical type next to the raw one.
function present(row: LeaveRequestRow) {
  return {
    id: row.id,
    employee: row.employee_name ?? row.raw_name,
    employee_mapped: row.employee_id !== null,
    type: leaveTypeLabel(resolveLeaveType(row.leave_kind, row.leave_type)),
    submitted_type: row.leave_type,
    start_date: row.start_date,
    end_date: row.end_date,
    working_days: row.working_days,
    hours: row.hours_requested,
    reason: row.reason,
    document_url: row.document_url,
    status: row.status,
    reviewer: row.reviewer_name,
    reviewed_at: row.reviewed_at,
    submitted_at: row.submitted_at,
  }
}

// Case-insensitive name matching for a mixed Turkish/English team: the 'tr'
// locale gets İ→i right, and folding the dotless ı back to i keeps "Irmak" or
// "Ian" (lowercased to ı) matching a query typed with a plain i.
function foldName(s: string): string {
  return s.toLocaleLowerCase('tr').replace(/ı/g, 'i')
}

function textResult(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] }
}

// ── Tool handlers ────────────────────────────────────────────────────────────

async function callTool(db: D1Database, auth: Auth, name: string, args: ToolArgs): Promise<ToolResult> {
  switch (name) {
    case 'list_leave_requests': {
      const status = args.status ?? 'pending'
      if (typeof status !== 'string' || !(STATUS_FILTER as readonly string[]).includes(status)) {
        throw new ToolError(`status must be one of ${STATUS_FILTER.join(', ')}`)
      }
      const employee = typeof args.employee === 'string' ? foldName(args.employee.trim()) : ''
      const from = optionalDate(args, 'from')
      const to = optionalDate(args, 'to')
      const limit = args.limit === undefined ? 50 : Number(args.limit)
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new ToolError('limit must be 1–200')

      const matches = (await listLeaveRequests(db)).filter(
        (r) =>
          (status === 'all' || r.status === status) &&
          (!employee ||
            foldName(r.employee_name ?? '').includes(employee) ||
            foldName(r.raw_name).includes(employee)) &&
          overlaps(r, from, to),
      )
      return textResult({
        total: matches.length,
        returned: Math.min(matches.length, limit),
        requests: matches.slice(0, limit).map(present),
      })
    }

    case 'who_is_off': {
      const date = optionalDate(args, 'date') ?? todayInTeamZone()
      const includePending = args.include_pending === true
      const rows = (await listLeaveRequests(db)).filter(
        (r) => (r.status === 'approved' || (includePending && r.status === 'pending')) && overlaps(r, date, date),
      )
      return textResult({
        date,
        off: rows.filter((r) => r.status === 'approved').map(present),
        ...(includePending ? { pending: rows.filter((r) => r.status === 'pending').map(present) } : {}),
      })
    }

    case 'get_leave_request': {
      const row = await getLeaveRequest(db, requiredId(args))
      if (!row) throw new ToolError('request not found')
      return textResult(present(row))
    }

    case 'approve_leave_request':
    case 'reject_leave_request': {
      const decision = name === 'approve_leave_request' ? 'approved' : 'rejected'
      const result = await reviewLeaveRequest(db, requiredId(args), decision, auth.username, auth.fullName)
      if (!result.ok) throw new ToolError(result.error)
      return textResult({ ok: true, request: present(result.request) })
    }

    default:
      throw new UnknownToolError(name)
  }
}


// ── JSON-RPC dispatch ────────────────────────────────────────────────────────

function rpcResult(id: JsonRpcId, result: unknown) {
  return { jsonrpc: '2.0', id, result }
}

function rpcError(id: JsonRpcId, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

// Handle one message. Returns null for notifications (nothing to send back).
async function handleMessage(db: D1Database, auth: Auth, msg: JsonRpcRequest): Promise<object | null> {
  // Validate before deciding it is a notification, so a body like null, 42 or {}
  // gets -32600 instead of a silent 202.
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
    return rpcError(null, -32600, 'Invalid Request')
  }
  const hasId = 'id' in msg
  const validId = !hasId || msg.id === null || typeof msg.id === 'string' || typeof msg.id === 'number'
  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !validId) {
    return rpcError(hasId && validId ? (msg.id ?? null) : null, -32600, 'Invalid Request')
  }
  if (!hasId) return null // notifications/initialized, notifications/cancelled, …
  const id = msg.id ?? null
  const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>

  switch (msg.method) {
    case 'initialize': {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          'Gatekeeper leave requests. Use who_is_off for who is away on a day, ' +
          'list_leave_requests (default: pending) for requests waiting for a decision, and ' +
          'approve_leave_request / reject_leave_request to decide one. Confirm with the user ' +
          'before approving or rejecting.',
      })
    }
    case 'ping':
      return rpcResult(id, {})
    case 'tools/list':
      return rpcResult(id, { tools: TOOLS })
    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : ''
      const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as ToolArgs
      try {
        return rpcResult(id, await callTool(db, auth, name, args))
      } catch (err) {
        if (err instanceof UnknownToolError) return rpcError(id, -32602, `Unknown tool: ${name}`)
        if (err instanceof ToolError) {
          return rpcResult(id, { content: [{ type: 'text', text: err.message }], isError: true })
        }
        console.error('mcp tool failed', name, err)
        return rpcResult(id, { content: [{ type: 'text', text: 'Internal error' }], isError: true })
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${msg.method}`)
  }
}

// ── HTTP entry point ─────────────────────────────────────────────────────────

export async function handleMcpRequest(c: Context): Promise<Response> {
  // Stateless server: there is no server-to-client stream to open (GET) and no
  // session to end (DELETE).
  if (c.req.method !== 'POST') {
    return c.json(rpcError(null, -32000, 'Method not allowed'), 405, { Allow: 'POST' })
  }

  const auth = c.get('auth') as Auth | null
  if (!auth) {
    return c.json(rpcError(null, -32001, 'Authentication required: send Authorization: Bearer <token>'), 401, {
      'WWW-Authenticate': 'Bearer realm="gatekeeper"',
    })
  }
  if (!auth.permissions.manage_leave) {
    return c.json(rpcError(null, -32003, 'Forbidden: the manage_leave permission is required'), 403)
  }

  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    return c.json(rpcError(null, -32700, 'Parse error'), 400)
  }

  const db = c.env.DB as D1Database
  if (Array.isArray(body)) {
    // JSON-RPC batch (allowed by the 2025-03-26 protocol revision).
    if (body.length === 0) return c.json(rpcError(null, -32600, 'Invalid Request'), 400)
    const replies = (await Promise.all(body.map((m) => handleMessage(db, auth, m)))).filter(
      (r): r is object => r !== null,
    )
    return replies.length ? c.json(replies) : c.body(null, 202)
  }

  const reply = await handleMessage(db, auth, body as JsonRpcRequest)
  return reply ? c.json(reply) : c.body(null, 202)
}
