import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import { DatabaseService, nowSeconds } from './database.service.js'

const MAX_AUDIT_ROWS = 2_000
const MAX_AUDIT_AGE_SECONDS = 90 * 86_400
const PRUNE_EVERY_N_WRITES = 100
const PRUNE_INTERVAL_MS = 3_600_000

export interface AuditListOptions {
  page?: number
  pageSize?: number
  q?: string
  status?: 'success' | 'failed'
}

@Injectable()
export class AuditService implements OnModuleInit, OnModuleDestroy {
  private writesSincePrune = 0
  private pruneTimer?: ReturnType<typeof setInterval>

  constructor(private readonly db: DatabaseService) {}

  onModuleInit() {
    this.prune()
    this.pruneTimer = setInterval(() => this.prune(), PRUNE_INTERVAL_MS)
    this.pruneTimer.unref?.()
  }

  onModuleDestroy() {
    if (this.pruneTimer) clearInterval(this.pruneTimer)
  }

  record(actor: string | null, action: string, target: string | null, status: string, reason: string | null = null) {
    this.db.run(
      'INSERT INTO audit_log (created_at,actor,action,target,status,reason) VALUES (?,?,?,?,?,?)',
      [nowSeconds(), actor, action, target, status, reason],
    )
    this.writesSincePrune += 1
    if (this.writesSincePrune >= PRUNE_EVERY_N_WRITES) {
      this.writesSincePrune = 0
      this.prune()
    }
  }

  prune(): number {
    const cutoff = nowSeconds() - MAX_AUDIT_AGE_SECONDS
    const ageResult = this.db.run('DELETE FROM audit_log WHERE created_at < ?', [cutoff])
    const overflowResult = this.db.run(
      `DELETE FROM audit_log WHERE id NOT IN (
        SELECT id FROM audit_log ORDER BY id DESC LIMIT ?
      )`,
      [MAX_AUDIT_ROWS],
    )
    return Number(ageResult.changes ?? 0) + Number(overflowResult.changes ?? 0)
  }

  recent(limit = 20) {
    return this.db.query(
      'SELECT id,created_at,actor,action,target,status,reason FROM audit_log ORDER BY created_at DESC, id DESC LIMIT ?',
      [limit],
    )
  }

  list(options: AuditListOptions = {}) {
    const conditions: string[] = []
    const params: any[] = []
    if (options.status === 'failed') {
      conditions.push("LOWER(status) != 'success'")
    } else if (options.status === 'success') {
      conditions.push("LOWER(status) = 'success'")
    }
    const q = options.q?.trim().toLowerCase()
    if (q) {
      const like = `%${q}%`
      conditions.push("(LOWER(COALESCE(actor,'')) LIKE ? OR LOWER(action) LIKE ? OR LOWER(COALESCE(target,'')) LIKE ? OR LOWER(COALESCE(reason,'')) LIKE ?)")
      params.push(like, like, like, like)
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    if (options.page != null || options.pageSize != null) {
      const pageSize = Math.min(200, Math.max(1, options.pageSize ?? 50))
      const page = Math.max(1, options.page ?? 1)
      const total = Number(this.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM audit_log ${where}`, params)?.count ?? 0)
      const offset = (page - 1) * pageSize
      const items = this.db.query(
        `SELECT id,created_at,actor,action,target,status,reason FROM audit_log ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        [...params, pageSize, offset],
      )
      return { items, total, page, page_size: pageSize }
    }
    return this.db.query(
      `SELECT id,created_at,actor,action,target,status,reason FROM audit_log ${where} ORDER BY created_at DESC, id DESC LIMIT 200`,
      params,
    )
  }
}
