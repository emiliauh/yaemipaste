import { Module } from '@nestjs/common'
import { MulterModule } from '@nestjs/platform-express'
import { resolve } from 'node:path'
import { AdminSettingsController } from './admin-settings.controller.js'
import { AdminUploadsController } from './admin-uploads.controller.js'
import { AdminUsersController } from './admin-users.controller.js'
import { AdminWebhooksController } from './admin-webhooks.controller.js'
import { ApiController } from './api.controller.js'
import { AuditService } from './audit.service.js'
import { AuthController } from './auth.controller.js'
import { AuthService } from './auth.service.js'
import { ConfigService } from './config.service.js'
import { DatabaseService } from './database.service.js'
import { MediaPreviewService } from './media-preview.service.js'
import { PasskeyService } from './passkey.service.js'
import { RateLimitService } from './rate-limit.service.js'
import { SettingsService } from './settings.service.js'
import { StorageService } from './storage.service.js'
import { TempFileStorage, maxFieldBytes, maxUploadFields, maxUploadFiles, tempDirName } from './temp-files.js'
import { WebhookService } from './webhook.service.js'

@Module({ providers: [ConfigService], exports: [ConfigService] })
class ConfigModule {}

@Module({
  imports: [
    ConfigModule,
    MulterModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        storage: new TempFileStorage(resolve(config.value.uploadPath, tempDirName)),
        limits: { files: maxUploadFiles, fields: maxUploadFields, fieldSize: maxFieldBytes },
      }),
    }),
  ],
  controllers: [
    AuthController,
    AdminSettingsController,
    AdminUsersController,
    AdminUploadsController,
    AdminWebhooksController,
    ApiController,
  ],
  providers: [
    DatabaseService,
    RateLimitService,
    SettingsService,
    AuditService,
    WebhookService,
    AuthService,
    PasskeyService,
    StorageService,
    MediaPreviewService,
  ],
})
export class AppModule {}
