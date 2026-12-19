import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, Res } from '@nestjs/common'
import type { Request, Response } from 'express'
import { AuthService } from './auth.service.js'
import { apiError } from './errors.js'
import { sendJsonWithEtag } from './serve-file.js'
import { WebhookService } from './webhook.service.js'

function parsePositiveId(value: string, label: string): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw apiError(400, `Invalid ${label} ID`)
  return parsed
}

@Controller('auth/admin')
export class AdminWebhooksController {
  constructor(
    private readonly auth: AuthService,
    private readonly webhooks: WebhookService,
  ) {}

  @Get('webhooks')
  listWebhooks(@Req() request: Request, @Res() response: Response) {
    this.auth.requireJwtAdmin(request)
    return sendJsonWithEtag(request, response, this.webhooks.healthState().webhooks)
  }

  @Post('webhooks')
  @HttpCode(200)
  createWebhook(@Req() request: Request, @Body() body: { url?: unknown; events?: unknown; secret?: unknown; enabled?: unknown }) {
    const actor = this.auth.requireJwtAdmin(request)
    return this.webhooks.create(body, actor.username)
  }

  // Static webhook routes must precede webhooks/:id
  @Post('webhooks/failures/dismiss')
  @HttpCode(200)
  dismissAllWebhookFailures(@Req() request: Request) {
    const actor = this.auth.requireJwtAdmin(request)
    return this.webhooks.dismissAllFailures(actor.username)
  }

  @Get('webhooks/deliveries')
  deliveries(
    @Req() request: Request,
    @Res() response: Response,
    @Query('page') page?: string,
    @Query('page_size') pageSize?: string,
  ) {
    this.auth.requireJwtAdmin(request)
    const parsedPage = page != null && /^\d+$/.test(page) ? Number(page) : undefined
    const parsedSize = pageSize != null && /^\d+$/.test(pageSize) ? Number(pageSize) : undefined
    return sendJsonWithEtag(request, response, this.webhooks.listDeliveries({ page: parsedPage, pageSize: parsedSize }))
  }

  @Patch('webhooks/:id')
  updateWebhook(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: { url?: unknown; events?: unknown; secret?: unknown; enabled?: unknown },
  ) {
    const actor = this.auth.requireJwtAdmin(request)
    return this.webhooks.update(parsePositiveId(id, 'webhook'), body, actor.username)
  }

  @Delete('webhooks/:id')
  deleteWebhook(@Req() request: Request, @Param('id') id: string) {
    const actor = this.auth.requireJwtAdmin(request)
    return this.webhooks.delete(parsePositiveId(id, 'webhook'), actor.username)
  }

  @Post('webhooks/:id/dismiss-failures')
  @HttpCode(200)
  dismissWebhookFailures(@Req() request: Request, @Param('id') id: string) {
    const actor = this.auth.requireJwtAdmin(request)
    return this.webhooks.dismissFailures(parsePositiveId(id, 'webhook'), actor.username)
  }

  @Post('webhooks/:id/test')
  @HttpCode(200)
  async testWebhook(@Req() request: Request, @Param('id') id: string) {
    const actor = this.auth.requireJwtAdmin(request)
    return await this.webhooks.test(parsePositiveId(id, 'webhook'), actor.username)
  }
}
