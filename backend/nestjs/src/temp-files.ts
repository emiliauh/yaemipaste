import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { unlink } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { Transform, pipeline } from 'node:stream'
import { pipeline as pipelineAsync } from 'node:stream/promises'
import type { HttpException } from '@nestjs/common'
import type { Request } from 'express'
import type { StorageEngine } from 'multer'
import { apiError } from './errors.js'

/** Hidden directory inside the upload root, so finishing an upload is a same-volume rename. */
export const tempDirName = '.rptmp'
/** Request key holding the per-file byte limit, set by the upload guard before Multer runs. */
export const uploadSizeLimit = Symbol('uploadSizeLimit')
export const maxUploadFiles = 4
export const maxUploadFields = 64
export const maxFieldBytes = 1024 * 1024
/** The most a valid multipart body can add beyond its file bytes (busboy caps part headers at 16 KiB). */
export const uploadOverheadBytes = maxUploadFields * maxFieldBytes + (maxUploadFields + maxUploadFiles) * 16 * 1024

export const tempFilePath = (directory: string) => join(directory, randomUUID())
export const removeTempFile = (path: string) => unlink(path).catch(() => undefined)
export const diskFull = () => apiError(507, 'insufficient storage')

/** Answer now instead of after Multer drains the rest of the body, then drop the connection. */
function rejectUpload(request: Request, error: HttpException) {
  const response = request.res
  if (!response || response.headersSent) return
  response.once('finish', () => request.destroy())
  response.status(error.getStatus()).set('Connection', 'close').json(error.getResponse())
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

/**
 * Multer's diskStorage never closes its write stream when the request aborts, which
 * leaks the descriptor and keeps the unlinked bytes on disk. A failed write is only
 * unlinked here once the stream has closed, so a slow open cannot recreate the file.
 */
export class TempFileStorage implements StorageEngine {
  constructor(private readonly directory: string) {}

  _handleFile(request: Request, file: Express.Multer.File, callback: (error?: any, info?: Partial<Express.Multer.File>) => void) {
    const path = tempFilePath(this.directory)
    const limit = (request as Request & { [uploadSizeLimit]?: number })[uploadSizeLimit]
    const output = createWriteStream(path, { flags: 'wx' })
    file.path = path
    if (limit != null) {
      let received = 0
      file.stream.on('data', (chunk: Buffer) => {
        received += chunk.length
        if (received <= limit) return
        const error = apiError(413, 'file exceeds the configured file size limit')
        rejectUpload(request, error)
        file.stream.destroy(error)
      })
    }
    output.once('error', (error: NodeJS.ErrnoException) => { if (error.code === 'ENOSPC') rejectUpload(request, diskFull()) })
    pipeline(file.stream, output, error => {
      const settle = () => {
        if (error) void removeTempFile(path).then(() => callback(error))
        else callback(null, { path, size: output.bytesWritten })
      }
      if (output.closed) settle()
      else output.once('close', settle)
    })
  }

  _removeFile(_request: Request, file: Express.Multer.File, callback: (error: Error | null) => void) {
    void removeTempFile(file.path).then(() => callback(null))
  }
}

/** Stream a remote body to disk, stopping as soon as it passes the limit. */
export async function saveRemoteBody(response: IncomingMessage, path: string, maximumBytes: number) {
  if (Number(response.headers['content-length']) > maximumBytes) {
    response.destroy()
    throw apiError(413, 'payload too large')
  }
  let total = 0
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length
      callback(total > maximumBytes ? apiError(413, 'payload too large') : null, chunk)
    },
  })
  await pipelineAsync(response, limiter, createWriteStream(path, { flags: 'wx' }))
}
