import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Req, Res } from '@nestjs/common'
import type { Request, Response } from 'express'
import { AuthService } from './auth.service.js'
import { ConfigService } from './config.service.js'
import { apiError } from './errors.js'

@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService, private readonly config: ConfigService) {}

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

  @Get('me') me(@Req() request: Request) { return this.auth.userData(this.auth.currentUserWithAvatar(request)) }

  @Put('me/avatar')
  @HttpCode(200)
  updateAvatar(@Req() request: Request, @Body() body: { color?: unknown; image?: unknown }) {
    const user = this.auth.currentUser(request)
    if (body?.color !== undefined && body.color !== null && typeof body.color !== 'string') throw apiError(400, 'Invalid avatar color')
    const color = typeof body?.color === 'string' && /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i.test(body.color.trim()) ? body.color.trim().toLowerCase() : null
    let image: string | null = null
    if (body?.image !== null && body?.image !== undefined) {
      if (typeof body.image !== 'string') throw apiError(400, 'Avatar image must be a compact base64 image data URL')
      const value = body.image.trim()
      if (value) {
        const match = value.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/)
        if (!match || value.length > 1_000_000) throw apiError(400, 'Avatar image must be a PNG, JPEG, or WebP base64 data URL')
        const b64 = match[2]
        if (b64.length % 4 !== 0 || Buffer.from(b64, 'base64').toString('base64') !== b64) {
          throw apiError(400, 'Avatar image has invalid base64 payload')
        }
        image = value
      }
    }
    return this.auth.updateAvatar(user, color, image)
  }

  @Get('sharex') sharex(@Req() request: Request, @Res() response: Response) {
    if (!this.config.value.sharexEnabled) throw apiError(400, 'ShareX support is disabled')
    const user = this.auth.currentUser(request)
    const uploadApi = (process.env.PASTE_API?.trim() || `${this.config.value.publicUrl}/api`).replace(/\/+$/, '') + '/'
    const body = {
      Version: '15.0.0', Name: `yaemipaste (${user.username})`, DestinationType: 'ImageUploader, FileUploader, TextUploader', RequestMethod: 'POST', RequestURL: uploadApi, Headers: { Authorization: user.token }, Body: 'MultipartFormData', FileFormName: 'file', URL: '{regex:^(.+)$|1}', ThumbnailURL: '', DeletionURL: '', ErrorMessage: '{response}',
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

  @Post('change-password') @HttpCode(200) async changePasswordLegacy(@Req() request: Request, @Body() body: { old_password?: unknown; new_password?: unknown }) { return await this.changePassword(request, body) }

  @Post('logout-all-devices') @HttpCode(200) logoutAll(@Req() request: Request) { return this.auth.logoutAllDevices(request) }
  @Post('sessions/logout-all') @HttpCode(200) logoutAllLegacy(@Req() request: Request) { return this.logoutAll(request) }

  private parsePasskeyId(id: string): number {
    const parsed = Number(id)
    if (!Number.isSafeInteger(parsed) || parsed <= 0) throw apiError(400, 'Invalid passkey ID')
    return parsed
  }

  @Get('passkeys') passkeys(@Req() request: Request) { this.auth.currentUser(request); return this.auth.passkeyList(request) }
  @Post('passkeys/register/begin') @HttpCode(200) passkeyRegisterBegin(@Req() request: Request) { return this.auth.passkeyRegisterBegin(request) }
  @Post('passkeys/register/finish') @HttpCode(200) passkeyRegisterFinish(@Req() request: Request, @Body() body: { credential?: unknown }) { return this.auth.passkeyRegisterFinish(request, body?.credential) }
  @Delete('passkeys/:id') passkeyDelete(@Req() request: Request, @Param('id') id: string) { return this.auth.passkeyDelete(request, this.parsePasskeyId(id)) }
  @Patch('passkeys/:id') passkeyRename(@Req() request: Request, @Param('id') id: string, @Body() body: { name?: unknown }) { return this.auth.passkeyRename(request, this.parsePasskeyId(id), typeof body?.name === 'string' ? body.name : '') }

  @Post('passkeys/auth/begin')
  @HttpCode(200)
  passkeyAuthBegin(@Req() request: Request, @Body() body: { username?: unknown }) {
    if (typeof body?.username !== 'string' || !body.username.trim()) throw apiError(400, 'Username is required')
    const normUser = body.username.trim().toLowerCase()
    if (!this.auth.rateLimit(`passkey-begin-ip:${request.ip}`, 20, 60_000) || !this.auth.rateLimit(`passkey-begin-user:${normUser}`, 10, 60_000)) {
      throw apiError(429, 'Too many passkey authentication attempts')
    }
    return this.auth.passkeyAuthBegin(body.username)
  }

  @Post('passkeys/auth/finish')
  @HttpCode(200)
  passkeyAuthFinish(@Req() request: Request, @Body() body: { username?: unknown; credential?: unknown }) {
    if (typeof body?.username !== 'string' || !body.username.trim()) throw apiError(400, 'Username is required')
    const normUser = body.username.trim().toLowerCase()
    if (!this.auth.rateLimit(`passkey-finish-ip:${request.ip}`, 20, 60_000) || !this.auth.rateLimit(`passkey-finish-user:${normUser}`, 10, 60_000)) {
      throw apiError(429, 'Too many passkey authentication attempts')
    }
    return this.auth.passkeyAuthFinish(body.username, body?.credential)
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
  @Delete('admin/tokens/:token') revokeToken(@Req() request: Request, @Param('token') token: string) { this.requireAdminBearer(request); return this.auth.revokeToken(token) }
}
