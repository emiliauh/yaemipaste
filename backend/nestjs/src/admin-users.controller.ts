import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Req, Res } from '@nestjs/common'
import type { Request, Response } from 'express'
import { AuditService } from './audit.service.js'
import { AuthService } from './auth.service.js'
import { apiError } from './errors.js'
import { sendJsonWithEtag } from './serve-file.js'
import { StorageService } from './storage.service.js'
import { WebhookService } from './webhook.service.js'

const CONFIRM_DELETE_USER = 'DELETE USER'
const CONFIRM_PURGE_UPLOADS = 'PURGE UPLOADS'

@Controller('auth/admin')
export class AdminUsersController {
  constructor(
    private readonly auth: AuthService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly webhooks: WebhookService,
  ) {}

  @Get('users')
  listUsers(@Req() request: Request, @Res() response: Response) {
    this.auth.requireJwtAdmin(request)
    return sendJsonWithEtag(request, response, this.auth.listUsers(this.storage.userUploadStatsMap()))
  }

  @Post('users')
  @HttpCode(200)
  async createUser(@Req() request: Request, @Body() body: { username?: unknown; password?: unknown; upload_token?: unknown; is_admin?: unknown }) {
    const actor = this.auth.requireJwtAdmin(request)
    if (typeof body?.username !== 'string' || typeof body?.password !== 'string') throw apiError(400, 'username and password must be strings')
    if (body.upload_token !== undefined && typeof body.upload_token !== 'string') throw apiError(400, 'upload_token must be a string')
    if (body.is_admin !== undefined && typeof body.is_admin !== 'boolean') throw apiError(400, 'is_admin must be a boolean')
    const created = await this.auth.createUser(body.username, body.password, body.upload_token ?? '', !!body.is_admin)
    this.audit.record(actor.username, 'admin.user.create', created.username, 'success')
    this.webhooks.dispatchWebhook('user.created', { username: created.username, is_admin: created.is_admin })
    return { detail: 'User created', username: created.username, upload_token: created.token }
  }

  @Post('registration-tokens')
  @HttpCode(200)
  createRegistrationToken(@Req() request: Request, @Body() body: { label?: unknown; ttl_seconds?: unknown }) {
    const actor = this.auth.requireJwtAdmin(request)
    if (body?.label !== undefined && body.label !== null && typeof body.label !== 'string') throw apiError(400, 'label must be a string')
    const rawTtl = body?.ttl_seconds
    const ttlSeconds = rawTtl == null || rawTtl === '' ? undefined : Number(rawTtl)
    if (ttlSeconds != null && (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 0)) {
      throw apiError(400, 'Token expiration must be a non-negative number of seconds')
    }
    const label = String(body?.label ?? '').trim().slice(0, 100) || 'generated'
    const token = this.auth.createRegistrationToken(label, ttlSeconds)
    const expiresAt = this.auth.listRegistrationTokens().find(row => row.label === label && row.status === 'available')?.expires_at ?? null
    this.audit.record(actor.username, 'admin.registration_token.create', label, 'success')
    return { detail: 'Registration token created', token, label, expires_at: expiresAt }
  }

  @Get('registration-tokens')
  listRegistrationTokens(@Req() request: Request, @Res() response: Response) {
    this.auth.requireJwtAdmin(request)
    return sendJsonWithEtag(request, response, this.auth.listRegistrationTokens())
  }

  // Must stay above registration-tokens/:tokenRef so Express does not capture "history" as a param.
  @Delete('registration-tokens/history')
  clearRegistrationTokenHistory(@Req() request: Request) {
    const actor = this.auth.requireJwtAdmin(request)
    const removed = this.auth.clearRegistrationTokenHistory()
    this.audit.record(actor.username, 'admin.registration_token.history.clear', String(removed), 'success')
    return { detail: 'Registration token history cleared', removed }
  }

  @Delete('registration-tokens/:tokenRef')
  revokeRegistrationToken(@Req() request: Request, @Param('tokenRef') tokenRef: string) {
    const actor = this.auth.requireJwtAdmin(request)
    this.auth.revokeRegistrationTokenByRef(tokenRef)
    this.audit.record(actor.username, 'admin.registration_token.revoke', tokenRef, 'success')
    return { detail: 'Registration token revoked' }
  }

  @Patch('users/:username')
  updateUser(@Req() request: Request, @Param('username') username: string, @Body() body: { suspended?: unknown; suspension_reason?: unknown; is_admin?: unknown }) {
    const actor = this.auth.requireJwtAdmin(request)
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw apiError(400, 'Invalid request body')
    const result = this.auth.updateUser(username, body, actor)
    this.audit.record(actor.username, 'admin.user.update', username, 'success')
    return result
  }

  @Post('users/:username/token')
  @HttpCode(200)
  rotateToken(@Req() request: Request, @Param('username') username: string, @Body() body: { token?: unknown }) {
    const actor = this.auth.requireJwtAdmin(request)
    if (body?.token !== undefined && typeof body.token !== 'string') throw apiError(400, 'token must be a string')
    const token = this.auth.rotateUserToken(username, body?.token ?? '')
    this.audit.record(actor.username, 'admin.user.token.rotate', username, 'success')
    return { detail: 'Token rotated', upload_token: token }
  }

  @Delete('users/:username')
  deleteUser(@Req() request: Request, @Param('username') username: string, @Body() body: { confirmation?: unknown }) {
    const actor = this.auth.requireJwtAdmin(request)
    if (typeof body?.confirmation !== 'string' || body.confirmation.trim() !== CONFIRM_DELETE_USER) {
      throw apiError(400, 'Confirmation text mismatch')
    }
    const normalized = username.trim().toLowerCase()
    if (normalized === actor.username) throw apiError(400, 'You cannot modify your own account')
    const target = this.auth.userByName(normalized)
    if (!target) throw apiError(404, 'User not found')
    if (target.is_admin && this.auth.userSummaryCounts().admin_count <= 1) {
      throw apiError(400, 'Cannot delete the last administrator')
    }
    for (const row of this.storage.uploadsByUsername(normalized)) {
      this.storage.removeAdminFile(this.storage.resolveAdminPath(String(row.path)))
    }
    this.auth.deleteUserRecord(target)
    this.audit.record(actor.username, 'admin.user.delete', normalized, 'success')
    this.webhooks.dispatchWebhook('user.deleted', { username: normalized })
    return { detail: 'User deleted' }
  }

  @Post('users/:username/purge')
  @HttpCode(200)
  purgeUser(@Req() request: Request, @Param('username') username: string, @Body() body: { confirmation?: unknown }) {
    const actor = this.auth.requireJwtAdmin(request)
    if (typeof body?.confirmation !== 'string' || body.confirmation.trim() !== CONFIRM_PURGE_UPLOADS) {
      throw apiError(400, 'Confirmation text mismatch')
    }
    let bytes = 0
    for (const row of this.storage.uploadsByUsername(username)) {
      bytes += Number(row.size_bytes ?? 0)
      this.storage.removeAdminFile(this.storage.resolveAdminPath(String(row.path)))
    }
    this.audit.record(actor.username, 'admin.uploads.purge_user', username, 'success')
    return { detail: 'User uploads purged', bytes_removed: bytes }
  }

  @Get('users/:username/uploads')
  userUploads(@Req() request: Request, @Param('username') username: string, @Res() response: Response) {
    this.auth.requireJwtAdmin(request)
    return sendJsonWithEtag(request, response, this.storage.uploadsByUsername(username))
  }
}
