import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Req, Res } from '@nestjs/common'
import type { Request, Response } from 'express'
import { AuthService } from './auth.service.js'
import { ConfigService } from './config.service.js'
import { apiError } from './errors.js'
import { PasskeyService } from './passkey.service.js'
import { matchesIfNoneMatch, sendJsonWithEtag } from './serve-file.js'

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly passkeys: PasskeyService,
    private readonly config: ConfigService,
  ) {}

  @Post('register')
  @HttpCode(200)
  async register(@Req() request: Request, @Body() body: { username?: unknown; password?: unknown; token?: unknown; turnstile_token?: unknown }) {
    if (!this.auth.rateLimit(`register:${request.ip}`, 10, 60_000)) throw apiError(429, 'Too many registration attempts')
    if (typeof body?.username !== 'string' || typeof body?.password !== 'string' || typeof body?.token !== 'string') {
      throw apiError(400, 'Username, password, and token must be strings')
    }
    const turnstileToken = typeof body.turnstile_token === 'string' ? body.turnstile_token : ''
    return await this.auth.register(body.username, body.password, body.token, turnstileToken)
  }

  @Post('login')
  @HttpCode(200)
  async login(@Req() request: Request, @Body() body: { username?: unknown; password?: unknown; turnstile_token?: unknown }) {
    if (!this.auth.rateLimit(`login:${request.ip}`, 10, 60_000)) throw apiError(429, 'Too many login attempts')
    if (typeof body?.username !== 'string' || typeof body?.password !== 'string') {
      throw apiError(400, 'Username and password must be strings')
    }
    const normUser = body.username.trim().toLowerCase()
    if (normUser && !this.auth.rateLimit(`login-user:${normUser}`, 10, 60_000)) throw apiError(429, 'Too many login attempts')
    const turnstileToken = typeof body.turnstile_token === 'string' ? body.turnstile_token : ''
    return await this.auth.login(body.username, body.password, turnstileToken)
  }

  @Post('token/status')
  @HttpCode(200)
  tokenStatus(@Req() request: Request, @Body() body: { token?: unknown }) {
    if (!this.auth.rateLimit(`token-status:${request.ip}`, 30, 60_000)) throw apiError(429, 'Too many token status requests')
    if (typeof body?.token !== 'string') throw apiError(400, 'Token is required')
    const token = body.token.trim()
    if (!token) throw apiError(400, 'Token is required')
    if (token.length > 256) throw apiError(400, 'Token is too long')
    return { status: this.auth.tokenStatus(token) }
  }

  @Get('me')
  me(@Req() request: Request, @Res() response: Response) {
    return sendJsonWithEtag(request, response, this.auth.userData(this.auth.currentUser(request)))
  }

  @Get('avatar/:id')
  avatar(
    @Req() request: Request,
    @Res() response: Response,
    @Param('id') id: string,
    @Query('v') version?: string,
    @Query('sig') sig?: string,
  ) {
    const userId = Number(id)
    const result = this.auth.getAvatarBinary(userId, String(version ?? ''), String(sig ?? ''))
    response.set({
      'Content-Type': result.mime,
      ETag: result.etag,
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    })
    if (matchesIfNoneMatch(request.headers['if-none-match'], result.etag)) {
      return response.status(304).end()
    }
    response.setHeader('Content-Length', String(result.buffer.length))
    return response.end(result.buffer)
  }

  @Put('me/avatar')
  @HttpCode(200)
  updateAvatar(@Req() request: Request, @Body() body: { color?: unknown; image?: unknown }) {
    const user = this.auth.currentUser(request)
    return this.auth.updateAvatar(user, body?.color, body?.image)
  }

  @Get('sharex')
  sharex(@Req() request: Request, @Res() response: Response) {
    if (!this.config.value.sharexEnabled) throw apiError(400, 'ShareX support is disabled')
    const user = this.auth.currentUser(request)
    const uploadApi = (process.env.PASTE_API?.trim() || `${this.config.value.publicUrl}/api`).replace(/\/+$/, '') + '/'
    const body = {
      Version: '15.0.0',
      Name: `yaemipaste (${user.username})`,
      DestinationType: 'ImageUploader, FileUploader, TextUploader',
      RequestMethod: 'POST',
      RequestURL: uploadApi,
      Headers: { Authorization: user.token },
      Body: 'MultipartFormData',
      FileFormName: 'file',
      URL: '{regex:^(.+)$|1}',
      ThumbnailURL: '',
      DeletionURL: '',
      ErrorMessage: '{response}',
    }
    response.setHeader('Content-Disposition', 'attachment; filename="yaemipaste.sxcu"')
    response.setHeader('Content-Type', 'application/json')
    return response.end(JSON.stringify(body))
  }

  @Post('password/change')
  @HttpCode(200)
  async changePassword(@Req() request: Request, @Body() body: { old_password?: unknown; new_password?: unknown }) {
    if (!this.auth.rateLimit(`password-change:${request.ip}`, 10, 5 * 60_000)) throw apiError(429, 'Too many password change attempts')
    if (typeof body?.old_password !== 'string' || typeof body?.new_password !== 'string') {
      throw apiError(400, 'Current and new password must be strings')
    }
    return await this.auth.changePassword(request, body.old_password, body.new_password)
  }

  @Post('logout-all-devices')
  @HttpCode(200)
  logoutAll(@Req() request: Request) {
    return this.auth.logoutAllDevices(request)
  }

  private parsePasskeyId(id: string): number {
    const parsed = Number(id)
    if (!Number.isSafeInteger(parsed) || parsed <= 0) throw apiError(400, 'Invalid passkey ID')
    return parsed
  }

  @Get('passkeys')
  listPasskeys(@Req() request: Request, @Res() response: Response) {
    return sendJsonWithEtag(request, response, this.passkeys.list(request))
  }

  @Post('passkeys/register/begin')
  @HttpCode(200)
  passkeyRegisterBegin(@Req() request: Request) {
    return this.passkeys.registerBegin(request)
  }

  @Post('passkeys/register/finish')
  @HttpCode(200)
  passkeyRegisterFinish(@Req() request: Request, @Body() body: { credential?: unknown }) {
    return this.passkeys.registerFinish(request, body?.credential)
  }

  @Delete('passkeys/:id')
  passkeyDelete(@Req() request: Request, @Param('id') id: string) {
    return this.passkeys.delete(request, this.parsePasskeyId(id))
  }

  @Patch('passkeys/:id')
  passkeyRename(@Req() request: Request, @Param('id') id: string, @Body() body: { name?: unknown }) {
    return this.passkeys.rename(request, this.parsePasskeyId(id), typeof body?.name === 'string' ? body.name : '')
  }

  @Post('passkeys/auth/begin')
  @HttpCode(200)
  passkeyAuthBegin(@Req() request: Request, @Body() body: { username?: unknown }) {
    if (typeof body?.username !== 'string' || !body.username.trim()) throw apiError(400, 'Username is required')
    const normUser = body.username.trim().toLowerCase()
    if (!this.auth.rateLimit(`passkey-begin-ip:${request.ip}`, 20, 60_000) || !this.auth.rateLimit(`passkey-begin-user:${normUser}`, 10, 60_000)) {
      throw apiError(429, 'Too many passkey authentication attempts')
    }
    return this.passkeys.authBegin(body.username)
  }

  @Post('passkeys/auth/finish')
  @HttpCode(200)
  passkeyAuthFinish(@Req() request: Request, @Body() body: { username?: unknown; credential?: unknown }) {
    if (typeof body?.username !== 'string' || !body.username.trim()) throw apiError(400, 'Username is required')
    const normUser = body.username.trim().toLowerCase()
    if (!this.auth.rateLimit(`passkey-finish-ip:${request.ip}`, 20, 60_000) || !this.auth.rateLimit(`passkey-finish-user:${normUser}`, 10, 60_000)) {
      throw apiError(429, 'Too many passkey authentication attempts')
    }
    return this.passkeys.authFinish(body.username, body?.credential)
  }

  private requireAdminBearer(request: Request) {
    if (!this.auth.rateLimit(`admin-bearer:${request.ip}`, 5, 60_000)) throw apiError(429, 'Too many admin authentication attempts')
    this.auth.requireAdminBearer(request)
  }

  @Post('admin/bootstrap')
  @HttpCode(200)
  async bootstrap(@Req() request: Request, @Body() body: { username?: unknown; password?: unknown; token?: unknown }) {
    this.requireAdminBearer(request)
    if (typeof body?.username !== 'string' || typeof body?.password !== 'string') {
      throw apiError(400, 'Username and password must be strings')
    }
    if (body.token !== undefined && typeof body.token !== 'string') throw apiError(400, 'Token must be a string')
    return await this.auth.bootstrap(body.username, body.password, body.token ?? '')
  }

  @Post('admin/tokens')
  @HttpCode(200)
  createToken(@Req() request: Request, @Body() body: { label?: unknown; ttl_seconds?: unknown }) {
    this.requireAdminBearer(request)
    if (body?.label !== undefined && typeof body.label !== 'string') throw apiError(400, 'Label must be a string')
    let ttlSeconds: number | undefined
    if (body?.ttl_seconds !== undefined && body.ttl_seconds !== null && body.ttl_seconds !== '') {
      const parsed = Number(body.ttl_seconds)
      if (!Number.isSafeInteger(parsed) || parsed < 0) throw apiError(400, 'ttl_seconds must be a non-negative integer')
      ttlSeconds = parsed
    }
    return { token: this.auth.createRegistrationToken(body?.label ?? 'generated', ttlSeconds) }
  }

  @Delete('admin/tokens/:token')
  revokeToken(@Req() request: Request, @Param('token') token: string) {
    this.requireAdminBearer(request)
    return this.auth.revokeToken(token)
  }
}
