import { Module } from '@nestjs/common'
import { MulterModule } from '@nestjs/platform-express'
import { resolve } from 'node:path'
import { ApiController } from './api.controller.js'
import { AdminController } from './admin.controller.js'
import { AuthController } from './auth.controller.js'
import { AuthService } from './auth.service.js'
import { ConfigService } from './config.service.js'
import { DatabaseService } from './database.service.js'
import { MediaPreviewService } from './media-preview.service.js'
import { StorageService } from './storage.service.js'
import { TempFileStorage, maxFieldBytes, maxUploadFields, maxUploadFiles, tempDirName } from './temp-files.js'

@Module({ providers: [ConfigService], exports: [ConfigService] })
class ConfigModule {}

@Module({
  imports: [
    ConfigModule,
    MulterModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({ storage: new TempFileStorage(resolve(config.value.uploadPath, tempDirName)), limits: { files: maxUploadFiles, fields: maxUploadFields, fieldSize: maxFieldBytes } }),
    }),
  ],
  controllers: [AuthController, AdminController, ApiController],
  providers: [DatabaseService, AuthService, StorageService, MediaPreviewService],
})
export class AppModule {}
