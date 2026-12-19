import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import { createHmac } from 'node:crypto'
import { AuditService } from './audit.service.js'
import { DatabaseService, nowSeconds } from './database.service.js'
import { decryptSecret, encryptSecret, tokenPreview } from './crypto.js'
import { apiError } from './errors.js'
import { assertPublicHttpUrl, assertSafeRedirect, requestPinnedHttp } from './safe-http.js'

const WEBHOOK_BATCH_TIMEOUT_MS = 10_000
const MAX_DELIVERY_ROWS = 500
const MAX_DELIVERY_AGE_SECONDS = 30 * 86_400
const PRUNE_EVERY_N_WRITES = 100
const PRUNE_INTERVAL_MS = 3_600_000

export type WebhookDeliveryOutcome = {
  delivery_id: number
  status: 'delivered' | 'failed'
  status_code: number | null
  error: string | null
  delivered_at: number
}

function isDiscordWebhook(url: URL): boolean {
  return /(^|\.)discord(?:app)?\.com$/i.test(url.hostname) && url.pathname.startsWith('/api/webhooks/')
}

function discordValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (value == null) return 'null'
  try { return JSON.stringify(value) } catch { return String(value) }
}

function discordCode(value: unknown): string {
  return `\`${discordValue(value).replaceAll('`', 'ˋ')}\``
}

function discordFieldValue(value: unknown): string {
  const text = discordValue(value)
  return text === 'null' || text === '' ? 'N/A' : text
}

function discordEventTitle(event: string): string {
  return ({
    'file.uploaded': 'File uploaded',
    'file.deleted': 'File deleted',
    'user.created': 'User created',
    'user.deleted': 'User deleted',
    'user.suspended': 'User suspended',
    'storage.threshold_reached': 'Storage threshold reached',
    'admin.purge.completed': 'Purge completed',
    'admin.settings.updated': 'Admin settings updated',
    'admin.webhook.test': 'Webhook test',
  } as Record<string, string>)[event] ?? event.replaceAll('.', ' ').replace(/\b\w/g, value => value.toUpperCase())
}

function discordFields(event: string, payload: Record<string, unknown>): Array<{ name: string; value: string; inline?: boolean }> {
  const field = (name: string, value: unknown, inline = true) => ({ name, value: discordFieldValue(value), inline })
  if (event === 'file.uploaded') {
    const file = discordFieldValue(payload.file)
    const url = typeof payload.url === 'string' && /^https?:\/\//i.test(payload.url) ? payload.url : ''
    return [
      { name: 'File', value: url ? `[${discordCode(file)}](${url})` : discordCode(file), inline: false },
      field('Uploader', payload.uploader),
      field('Source', payload.source),
      field('Size', payload.size_bytes == null ? 'N/A' : `${payload.size_bytes} bytes`),
    ]
  }
  if (event === 'file.deleted') {
    return [
      field('File', payload.file, false),
      field('Owner', payload.owner),
      field('Size removed', payload.bytes_removed == null ? 'N/A' : `${payload.bytes_removed} bytes`),
    ]
  }
  if (event === 'admin.webhook.test') return []
  return Object.entries(payload).slice(0, 25).map(([key, value]) => field(key.replaceAll('_', ' ').replace(/\b\w/g, item => item.toUpperCase()), discordValue(value)))
}

function webhookPayload(url: URL, event: string, createdAt: number, payload: Record<string, unknown>): string {
  if (!isDiscordWebhook(url)) {
    return JSON.stringify({ event, created_at: createdAt, payload })
  }
  const fileUrl = typeof payload.url === 'string' && /^https?:\/\//i.test(payload.url) ? payload.url : undefined
  const embed = {
    title: discordEventTitle(event),
    ...(fileUrl ? { url: fileUrl } : {}),
    color: event === 'admin.webhook.test' ? 0xb18cff : 0x74b7ff,
    description: `**yaemipaste** · ${discordCode(event)}`,
    fields: discordFields(event, payload),
    footer: { text: 'yaemipaste' },
    timestamp: new Date(createdAt * 1000).toISOString(),
  }
  return JSON.stringify({ username: 'yaemipaste', embeds: [embed], allowed_mentions: { parse: [] } })
}

function webhookRequestUrl(url: URL): URL {
  if (!isDiscordWebhook(url)) return url
  const next = new URL(url)
  next.searchParams.set('wait', 'true')
  return next
}

function parseEvents(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw apiError(400, 'events must be an array of strings')
  }
  return [...new Set(value.map(item => item.trim().toLowerCase()).filter(Boolean))]
}

function validateWebhookUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) throw apiError(400, 'Invalid webhook URL')
  let parsed: URL
  try { parsed = new URL(value) } catch { throw apiError(400, 'Invalid webhook URL') }
  try { assertPublicHttpUrl(parsed) } catch { throw apiError(400, 'Webhook URL must use a public HTTP(S) host') }
  return parsed.toString()
}

@Injectable()
export class WebhookService implements OnModuleInit, OnModuleDestroy {
  private writesSincePrune = 0
  private pruneTimer?: ReturnType<typeof setInterval>

  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit() {
    this.pruneDeliveries()
    this.pruneTimer = setInterval(() => this.pruneDeliveries(), PRUNE_INTERVAL_MS)
    this.pruneTimer.unref?.()
  }

  onModuleDestroy() {
    if (this.pruneTimer) clearInterval(this.pruneTimer)
  }

  /**
   * Prunes historical deliveries while keeping the latest completed delivery
   * per webhook and all undismissed failed deliveries so health status never loses state.
   */
  pruneDeliveries(): number {
    const cutoff = nowSeconds() - MAX_DELIVERY_AGE_SECONDS
    const keepClause = `
      AND NOT (status = 'failed' AND dismissed_at IS NULL)
      AND id NOT IN (
        SELECT MAX(id) FROM webhook_deliveries
        WHERE webhook_id IS NOT NULL AND status IN ('delivered', 'failed')
        GROUP BY webhook_id
      )
    `
    const ageRes = this.db.run(
      `DELETE FROM webhook_deliveries WHERE created_at < ? ${keepClause}`,
      [cutoff],
    )
    const overflowRes = this.db.run(
      `DELETE FROM webhook_deliveries WHERE id NOT IN (
        SELECT id FROM webhook_deliveries ORDER BY id DESC LIMIT ?
      ) ${keepClause}`,
      [MAX_DELIVERY_ROWS],
    )
    return Number(ageRes.changes ?? 0) + Number(overflowRes.changes ?? 0)
  }

  /** Single CTE scan computing per-webhook latest state and undismissed failure counts. */
  healthState() {
    const webhookRows = this.db.query<{
      id: number
      url: string
      events: string
      enabled: number
      secret_preview: string | null
      created_at: number
      updated_at: number
      updated_by: string | null
    }>('SELECT id,url,events,enabled,secret_preview,created_at,updated_at,updated_by FROM webhooks ORDER BY id')

    const aggRows = this.db.query<{
      webhook_id: number | null
      undismissed_failures: number
      latest_status: string | null
      latest_status_code: number | null
      latest_error: string | null
      latest_at: number | null
      latest_completed_status: string | null
    }>(`
      WITH ranked AS (
        SELECT
          webhook_id,
          status,
          status_code,
          error,
          created_at,
          delivered_at,
          dismissed_at,
          ROW_NUMBER() OVER (PARTITION BY webhook_id ORDER BY id DESC) AS rn_any,
          CASE
            WHEN status IN ('delivered', 'failed')
            THEN ROW_NUMBER() OVER (
              PARTITION BY webhook_id, CASE WHEN status IN ('delivered', 'failed') THEN 1 ELSE 0 END
              ORDER BY id DESC
            )
            ELSE NULL
          END AS rn_completed
        FROM webhook_deliveries
      )
      SELECT
        webhook_id,
        SUM(CASE WHEN status = 'failed' AND dismissed_at IS NULL THEN 1 ELSE 0 END) AS undismissed_failures,
        MAX(CASE WHEN rn_any = 1 THEN status END) AS latest_status,
        MAX(CASE WHEN rn_any = 1 THEN status_code END) AS latest_status_code,
        MAX(CASE WHEN rn_any = 1 THEN error END) AS latest_error,
        MAX(CASE WHEN rn_any = 1 THEN COALESCE(delivered_at, created_at) END) AS latest_at,
        MAX(CASE WHEN rn_completed = 1 THEN status END) AS latest_completed_status
      FROM ranked
      GROUP BY webhook_id
    `)

    let orphanedFailureCount = 0
    const statsByWebhook = new Map<number, (typeof aggRows)[number]>()
    for (const row of aggRows) {
      if (row.webhook_id == null) orphanedFailureCount += Number(row.undismissed_failures ?? 0)
      else statsByWebhook.set(Number(row.webhook_id), row)
    }

    const failingWebhookIds: number[] = []
    const dismissibleWebhookIds: number[] = []
    let activeFailingCount = 0
    let dismissibleCount = orphanedFailureCount

    const webhooks = webhookRows.map(row => {
      const enabled = Number(row.enabled) === 1
      const stats = statsByWebhook.get(Number(row.id))
      const currentlyFailing = enabled && stats?.latest_completed_status === 'failed'
      const undismissedFailureCount = Number(stats?.undismissed_failures ?? 0)
      const failuresDismissible = undismissedFailureCount > 0 && !currentlyFailing

      if (currentlyFailing) {
        failingWebhookIds.push(row.id)
        activeFailingCount += undismissedFailureCount
      } else if (failuresDismissible) {
        dismissibleWebhookIds.push(row.id)
        dismissibleCount += undismissedFailureCount
      }

      return {
        ...row,
        events: String(row.events).split(',').filter(Boolean),
        enabled,
        secret_configured: !!row.secret_preview,
        currently_failing: currentlyFailing,
        undismissed_failure_count: undismissedFailureCount,
        failures_dismissible: failuresDismissible,
        last_delivery_status: stats?.latest_status ?? null,
        last_delivery_at: stats?.latest_at == null ? null : Number(stats.latest_at),
        last_delivery_status_code: stats?.latest_status_code == null ? null : Number(stats.latest_status_code),
        last_delivery_error: stats?.latest_error ?? null,
      }
    })

    const totalUndismissed = activeFailingCount + dismissibleCount
    return {
      webhooks,
      summary: {
        failing_webhook_ids: failingWebhookIds,
        dismissible_webhook_ids: dismissibleWebhookIds,
        active_failing_count: activeFailingCount,
        dismissible_count: dismissibleCount,
        total_undismissed: totalUndismissed,
        has_orphaned_failures: orphanedFailureCount > 0,
        can_dismiss_all: totalUndismissed > 0 && activeFailingCount === 0,
        can_dismiss_resolved: dismissibleCount > 0,
      },
    }
  }

  recentFailedDeliveries(limit = 10) {
    return this.db.query(
      "SELECT id,webhook_id,event,status,status_code,error,created_at,delivered_at,dismissed_at FROM webhook_deliveries WHERE status='failed' AND dismissed_at IS NULL ORDER BY id DESC LIMIT ?",
      [limit],
    )
  }

  listDeliveries(options: { page?: number; pageSize?: number } = {}) {
    if (options.page != null || options.pageSize != null) {
      const pageSize = Math.min(200, Math.max(1, options.pageSize ?? 50))
      const page = Math.max(1, options.page ?? 1)
      const total = Number(this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM webhook_deliveries')?.count ?? 0)
      const offset = (page - 1) * pageSize
      const items = this.db.query(
        'SELECT id,webhook_id,event,status,status_code,error,created_at,delivered_at,dismissed_at FROM webhook_deliveries ORDER BY id DESC LIMIT ? OFFSET ?',
        [pageSize, offset],
      )
      return { items, total, page, page_size: pageSize }
    }
    return this.db.query(
      'SELECT id,webhook_id,event,status,status_code,error,created_at,delivered_at,dismissed_at FROM webhook_deliveries ORDER BY id DESC LIMIT 100',
    )
  }

  create(body: { url?: unknown; events?: unknown; secret?: unknown; enabled?: unknown }, actorUsername: string) {
    const url = validateWebhookUrl(body?.url)
    const list = parseEvents(body?.events)
    if (!list.length) throw apiError(400, 'At least one webhook event is required')
    if (body?.secret !== undefined && body.secret !== null && typeof body.secret !== 'string') throw apiError(400, 'secret must be a string or null')
    if (body?.enabled !== undefined && typeof body.enabled !== 'boolean') throw apiError(400, 'enabled must be a boolean')
    const secret = typeof body?.secret === 'string' ? body.secret.trim() : ''
    const now = nowSeconds()
    const secretEnc = secret ? encryptSecret(this.db.secretKey, secret) : null
    const result: any = this.db.run(
      'INSERT INTO webhooks (url,events,secret_preview,secret_enc,enabled,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,?)',
      [url, list.join(','), secret ? tokenPreview(secret) : null, secretEnc, body?.enabled === false ? 0 : 1, now, now, actorUsername],
    )
    this.audit.record(actorUsername, 'admin.webhook.create', url, 'success')
    return { detail: 'Webhook created', id: Number(result.lastInsertRowid) }
  }

  update(hookId: number, body: { url?: unknown; events?: unknown; secret?: unknown; enabled?: unknown }, actorUsername: string) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw apiError(400, 'Invalid request body')
    const current = this.db.get('SELECT id FROM webhooks WHERE id=?', [hookId])
    if (!current) throw apiError(404, 'Webhook not found')
    if (body.url !== undefined) this.db.run('UPDATE webhooks SET url=? WHERE id=?', [validateWebhookUrl(body.url), hookId])
    if (body.events !== undefined) {
      const list = parseEvents(body.events)
      if (!list.length) throw apiError(400, 'At least one webhook event is required')
      this.db.run('UPDATE webhooks SET events=? WHERE id=?', [list.join(','), hookId])
    }
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw apiError(400, 'enabled must be a boolean')
      this.db.run('UPDATE webhooks SET enabled=? WHERE id=?', [body.enabled ? 1 : 0, hookId])
    }
    if (body.secret !== undefined) {
      if (body.secret !== null && typeof body.secret !== 'string') throw apiError(400, 'secret must be a string or null')
      const secret = typeof body.secret === 'string' ? body.secret.trim() : ''
      const secretEnc = secret ? encryptSecret(this.db.secretKey, secret) : null
      this.db.run('UPDATE webhooks SET secret_preview=?,secret_enc=? WHERE id=?', [secret ? tokenPreview(secret) : null, secretEnc, hookId])
    }
    this.db.run('UPDATE webhooks SET updated_at=?,updated_by=? WHERE id=?', [nowSeconds(), actorUsername, hookId])
    return { detail: 'Webhook updated' }
  }

  delete(hookId: number, actorUsername: string) {
    const result: any = this.db.run('DELETE FROM webhooks WHERE id=?', [hookId])
    if (!result.changes) throw apiError(404, 'Webhook not found')
    this.audit.record(actorUsername, 'admin.webhook.delete', String(hookId), 'success')
    return { detail: 'Webhook deleted' }
  }

  dismissAllFailures(actorUsername: string) {
    const { summary } = this.healthState()
    if (summary.total_undismissed === 0) {
      return {
        detail: 'No failed webhook alerts to dismiss',
        dismissed: 0,
        remaining_active_failures: 0,
        blocked_webhook_ids: [] as number[],
      }
    }
    if (summary.dismissible_count === 0) {
      throw apiError(409, 'Active webhook failures cannot be dismissed until a test or delivery succeeds')
    }
    const now = nowSeconds()
    const result: any = summary.failing_webhook_ids.length > 0
      ? this.db.run(
          `UPDATE webhook_deliveries SET dismissed_at=? WHERE status='failed' AND dismissed_at IS NULL AND (webhook_id IS NULL OR webhook_id NOT IN (${summary.failing_webhook_ids.map(() => '?').join(',')}))`,
          [now, ...summary.failing_webhook_ids],
        )
      : this.db.run("UPDATE webhook_deliveries SET dismissed_at=? WHERE status='failed' AND dismissed_at IS NULL", [now])
    const dismissed = Number(result.changes ?? 0)
    this.audit.record(actorUsername, 'admin.webhook.failures.dismiss_all', null, 'success', `${dismissed} dismissed`)
    return {
      detail: summary.active_failing_count > 0
        ? `Dismissed ${dismissed} resolved failure${dismissed === 1 ? '' : 's'}; ${summary.active_failing_count} active remaining`
        : 'Webhook failures dismissed',
      dismissed,
      remaining_active_failures: summary.active_failing_count,
      blocked_webhook_ids: summary.failing_webhook_ids,
    }
  }

  dismissFailures(hookId: number, actorUsername: string) {
    const hook = this.db.get<{ id: number; enabled: number }>('SELECT id,enabled FROM webhooks WHERE id=?', [hookId])
    if (!hook) throw apiError(404, 'Webhook not found')
    if (Number(hook.enabled) === 1) {
      const latest = this.db.get<{ status: string }>(
        "SELECT status FROM webhook_deliveries WHERE webhook_id=? AND status IN ('delivered','failed') ORDER BY id DESC LIMIT 1",
        [hookId],
      )
      if (latest?.status === 'failed') {
        throw apiError(409, 'Webhook is still failing. Run a passing test before dismissing.')
      }
    }
    const result: any = this.db.run(
      "UPDATE webhook_deliveries SET dismissed_at=? WHERE webhook_id=? AND status='failed' AND dismissed_at IS NULL",
      [nowSeconds(), hookId],
    )
    const dismissed = Number(result.changes ?? 0)
    this.audit.record(actorUsername, 'admin.webhook.failures.dismiss', String(hookId), 'success', `${dismissed} dismissed`)
    return {
      detail: dismissed ? 'Webhook failures dismissed' : 'No failed deliveries to dismiss',
      dismissed,
      webhook_id: hookId,
    }
  }

  async test(hookId: number, actorUsername: string) {
    const hook = this.db.get<{ id: number; enabled: number }>('SELECT id,enabled FROM webhooks WHERE id=?', [hookId])
    if (!hook) throw apiError(404, 'Webhook not found')
    if (Number(hook.enabled) !== 1) {
      this.audit.record(actorUsername, 'admin.webhook.test', String(hookId), 'skipped')
      return { detail: 'Webhook test disabled', delivered: false }
    }
    const outcome = await this.deliverWebhookNow(hookId, 'admin.webhook.test', { webhook_id: hookId, actor: actorUsername })
    if (!outcome) {
      this.audit.record(actorUsername, 'admin.webhook.test', String(hookId), 'skipped')
      return { detail: 'Webhook test disabled', delivered: false }
    }
    const delivered = outcome.status === 'delivered'
    this.audit.record(actorUsername, 'admin.webhook.test', String(hookId), delivered ? 'success' : 'failed', outcome.error)
    return {
      detail: delivered
        ? (outcome.status_code ? `Webhook test passed (HTTP ${outcome.status_code})` : 'Webhook test passed')
        : (outcome.error ? `Webhook test failed: ${outcome.error}` : 'Webhook test failed'),
      delivered,
      status: outcome.status,
      status_code: outcome.status_code,
      error: outcome.error,
      delivery_id: outcome.delivery_id,
    }
  }

  hasWebhookFor(event: string): boolean {
    return this.db.query<{ events: string }>('SELECT events FROM webhooks WHERE enabled=1')
      .some(hook => hook.events.split(',').map(value => value.trim()).includes(event))
  }

  private async deliverToHook(
    hook: { id: number; url: string; events: string; secret_enc: string | null },
    event: string,
    payload: Record<string, unknown>,
    createdAt: number,
    signal?: AbortSignal,
  ): Promise<WebhookDeliveryOutcome> {
    const target = new URL(hook.url)
    const body = webhookPayload(target, event, createdAt, payload)
    const delivery = this.db.run(
      'INSERT INTO webhook_deliveries (webhook_id,event,status,created_at) VALUES (?,?,?,?)',
      [hook.id, event, 'pending', createdAt],
    )
    const deliveryId = Number(delivery.lastInsertRowid)
    let statusCode: number | null = null
    let error = ''
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(body)),
      }
      const secret = decryptSecret(this.db.secretKey, hook.secret_enc)
      if (secret) {
        const timestamp = String(createdAt)
        const sig = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
        headers['X-Yaemipaste-Timestamp'] = timestamp
        headers['X-Yaemipaste-Signature-256'] = `sha256=${sig}`
      }
      let current = webhookRequestUrl(target)
      let response: Awaited<ReturnType<typeof requestPinnedHttp>> | undefined
      for (let attempt = 0; attempt < 5; attempt++) {
        response = await requestPinnedHttp(current, { method: 'POST', headers, body, timeoutMs: 5_000, signal })
        const status = response.statusCode ?? 0
        if (status < 300 || status >= 400) break
        const locationHeader = response.headers.location
        const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader
        response.destroy()
        if (!location) throw new Error('webhook redirect is invalid')
        const nextUrl = new URL(location, current)
        assertSafeRedirect(current, nextUrl)
        current = nextUrl
      }
      if (!response) throw new Error('webhook request failed')
      statusCode = response.statusCode ?? null
      if (statusCode == null || statusCode < 200 || statusCode >= 300) error = `HTTP ${statusCode ?? 0}`
      response.destroy()
    } catch (cause) {
      error = String(cause instanceof Error ? cause.message : cause)
    }
    const finalStatus: 'delivered' | 'failed' = error ? 'failed' : 'delivered'
    const deliveredAt = nowSeconds()
    this.db.run(
      'UPDATE webhook_deliveries SET status=?,status_code=?,error=?,delivered_at=? WHERE id=?',
      [finalStatus, statusCode, error || null, deliveredAt, deliveryId],
    )
    this.writesSincePrune += 1
    if (this.writesSincePrune >= PRUNE_EVERY_N_WRITES) {
      this.writesSincePrune = 0
      this.pruneDeliveries()
    }
    return {
      delivery_id: deliveryId,
      status: finalStatus,
      status_code: statusCode,
      error: error || null,
      delivered_at: deliveredAt,
    }
  }

  async deliverWebhookNow(hookId: number, event: string, payload: Record<string, unknown>): Promise<WebhookDeliveryOutcome | null> {
    const hook = this.db.get<{ id: number; url: string; events: string; secret_enc: string | null }>(
      'SELECT id,url,events,secret_enc FROM webhooks WHERE id=? AND enabled=1',
      [hookId],
    )
    if (!hook) return null
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(new Error('webhook delivery deadline exceeded')), WEBHOOK_BATCH_TIMEOUT_MS)
    deadline.unref?.()
    try {
      return await this.deliverToHook(hook, event, payload, nowSeconds(), controller.signal)
    } finally {
      clearTimeout(deadline)
    }
  }

  dispatchWebhook(event: string, payload: Record<string, unknown>) {
    void (async () => {
      type HookRow = { id: number; url: string; events: string; secret_enc: string | null }
      const hooks: HookRow[] = event === 'admin.webhook.test'
        ? this.db.query<HookRow>('SELECT id,url,events,secret_enc FROM webhooks WHERE id=? AND enabled=1', [Number(payload.webhook_id)])
        : this.db.query<HookRow>('SELECT id,url,events,secret_enc FROM webhooks WHERE enabled=1')
          .filter(hook => hook.events.split(',').map(value => value.trim()).includes(event))
      if (!hooks.length) return

      const createdAt = nowSeconds()
      const controller = new AbortController()
      const deadline = setTimeout(() => controller.abort(new Error('webhook delivery deadline exceeded')), WEBHOOK_BATCH_TIMEOUT_MS)
      deadline.unref?.()

      try {
        await Promise.allSettled(hooks.map(hook => this.deliverToHook(hook, event, payload, createdAt, controller.signal)))
      } finally {
        clearTimeout(deadline)
      }
    })().catch(() => { /* best-effort delivery */ })
  }
}
