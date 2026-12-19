import { displayUploaderName, formatTimestamp, type AdminUpload } from '../../lib/api'
import type { AdminScope } from '../../lib/adminData'
import type { StatusVariant } from '../StatusBadge.vue'

export const ADMIN_TABS = ['Overview', 'Users', 'Uploads', 'Settings', 'Webhooks', 'Audit'] as const
export type AdminTab = typeof ADMIN_TABS[number]

export const ADMIN_PAGE_SIZE = 10
export const UPLOAD_PAGE_SIZES = [15, 30, 45] as const
export type UploadPageSize = typeof UPLOAD_PAGE_SIZES[number]

export const DEFAULT_WEBHOOK_EVENTS = 'file.uploaded,file.deleted'

export const WEBHOOK_EVENT_OPTIONS = [
  { value: 'file.uploaded', label: 'File uploaded' },
  { value: 'file.deleted', label: 'File deleted' },
  { value: 'user.created', label: 'User created' },
  { value: 'user.deleted', label: 'User deleted' },
]

export type ConfirmationRequest = {
  title: string
  message: string
  detail?: string
  confirmLabel: string
  success: string
  scopes?: AdminScope[]
  work: () => Promise<unknown>
}

export function tabToScope(target: AdminTab): AdminScope {
  return target.toLowerCase() as AdminScope
}

export function ts(value: number | string | null | undefined): string {
  const formatted = formatTimestamp(value)
  return formatted === 'N/A' ? '-' : formatted
}

export function pageCount(total: number, size = ADMIN_PAGE_SIZE): number {
  return Math.max(1, Math.ceil(total / size))
}

export function clampPage(current: number, total: number, size = ADMIN_PAGE_SIZE): number {
  const max = pageCount(total, size)
  if (current < 1) return 1
  if (current > max) return max
  return current
}

export function formatPageLabel(current: number, total: number, size = ADMIN_PAGE_SIZE): string {
  if (total === 0) return '0 items'
  const page = clampPage(current, total, size)
  const start = (page - 1) * size + 1
  const end = Math.min(total, page * size)
  return `Showing ${start}-${end} of ${total}`
}

export function uploadFileName(upload: AdminUpload): string {
  const fileName = upload.file_name?.trim()
  if (fileName) return fileName
  return upload.path.split('/').filter(Boolean).at(-1) ?? ''
}

export function uploadDisplayName(upload: AdminUpload): string {
  return (upload.display_name?.trim() || uploadFileName(upload)).replace(/\.\d{6,}$/, '')
}

export function splitUploadDisplayName(upload: AdminUpload): { base: string; ext: string } {
  const name = uploadDisplayName(upload)
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return { base: name, ext: '' }
  return { base: name.slice(0, dot), ext: name.slice(dot) }
}

export function isShareXUpload(upload: AdminUpload): boolean {
  return (upload.source ?? '').trim().toLowerCase() === 'sharex'
}

export function isEncryptedUpload(upload: AdminUpload): boolean {
  return Boolean(upload.password_salt) || /\.rpenc(?:\.\d{6,})?$/i.test(uploadFileName(upload))
}

export function uploadOwner(upload: AdminUpload): string {
  const owner = displayUploaderName(upload.owner ?? upload.uploader)
  return owner.replace(/\s+\(sharex\)$/i, '').trim() || 'Unattributed'
}

export function webhookEventLabel(event: string): string {
  return WEBHOOK_EVENT_OPTIONS.find((option) => option.value === event)?.label
    ?? event.replace(/\./g, ' ')
}

export function isAuditFailed(status: string): boolean {
  const normalized = status.trim().toLowerCase()
  return normalized === 'failed' || normalized === 'error' || normalized === 'denied' || normalized === 'rejected'
}

export function auditStatusVariant(status: string): StatusVariant {
  if (isAuditFailed(status)) return 'error'
  const normalized = status.trim().toLowerCase()
  if (normalized === 'ok' || normalized === 'success' || normalized === 'succeeded' || normalized === 'allowed') return 'enabled'
  return 'neutral'
}

export function auditStatusLabel(status: string): string {
  const normalized = status.trim().toLowerCase()
  if (normalized === 'ok' || normalized === 'success' || normalized === 'succeeded') return 'Success'
  if (isAuditFailed(status)) return 'Failed'
  return status.charAt(0).toUpperCase() + status.slice(1)
}

export function positionAnchoredMenu(
  trigger: HTMLElement | null,
  panel: HTMLElement | null,
  align: 'left' | 'right' = 'left',
): Record<string, string> {
  if (!trigger || !panel) return {}
  const gutter = 8
  const gap = 6
  const triggerBox = trigger.getBoundingClientRect()
  const panelBox = panel.getBoundingClientRect()
  const containingCard = trigger.closest<HTMLElement>('.card')
  const cardBox = containingCard?.getBoundingClientRect()
  const minLeft = Math.max(gutter, (cardBox?.left ?? gutter) + gutter)
  const maxRight = Math.min(window.innerWidth - gutter, (cardBox?.right ?? window.innerWidth - gutter) - gutter)
  const maxLeft = Math.max(minLeft, maxRight - panelBox.width)
  const preferredLeft = align === 'right' ? triggerBox.right - panelBox.width : triggerBox.left
  const left = Math.max(minLeft, Math.min(preferredLeft, maxLeft))
  const below = triggerBox.bottom + gap
  const above = triggerBox.top - panelBox.height - gap
  const top = below + panelBox.height <= window.innerHeight - gutter
    ? below
    : Math.max(gutter, Math.min(above, window.innerHeight - panelBox.height - gutter))
  return { left: `${left}px`, top: `${top}px` }
}
