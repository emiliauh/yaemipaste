import type { Response } from 'express'
import { isPreviewAbortError } from './media-preview.service.js'

export async function runWithDisconnectAbort<T>(
  response: Response,
  task: (signal: AbortSignal) => Promise<T>,
): Promise<{ completed: true; value: T } | { completed: false }> {
  const controller = new AbortController()
  const onClose = () => {
    if (!response.writableEnded) controller.abort()
  }
  response.on('close', onClose)
  try {
    const value = await task(controller.signal)
    return { completed: true, value }
  } catch (error) {
    if (controller.signal.aborted || isPreviewAbortError(error)) {
      if (!response.headersSent && !response.writableEnded && !response.destroyed) {
        response.status(499).end()
      }
      return { completed: false }
    }
    throw error
  } finally {
    response.off('close', onClose)
  }
}

export function previewImageHeaders(contentType: string): Record<string, string> {
  return {
    'Content-Type': contentType,
    'Cache-Control': 'private, max-age=3600',
    Vary: 'Authorization',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  }
}

export function previewStoryboardHeaders(): Record<string, string> {
  return {
    'Cache-Control': 'private, no-store',
  }
}
