<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  adminBulkDeleteUploads,
  adminClearRegistrationTokenHistory,
  adminCreateRegistrationToken,
  adminCreateUser,
  adminCreateWebhook,
  adminDeleteUpload,
  adminDeleteUser,
  adminDeleteWebhook,
  adminDismissAllWebhookFailures,
  adminDismissWebhookFailures,
  adminListRegistrationTokens,
  adminPurgeExpired,
  adminPurgeUserUploads,
  adminRevokeRegistrationToken,
  adminRotateUserToken,
  adminTestWebhook,
  adminUpdateSettings,
  adminUpdateUser,
  adminUpdateWebhook,
  adminUploadContentUrl,
  adminUploadStoryboardUrl,
  adminUploadStreamUrl,
  adminUploadThumbUrl,
  adminUploads,
  displayUploaderName,
  formatBytes,
  formatTimestamp,
  getAuthJwt,
  getAuthUsername,
  isOnline,
  publicDownloadUrl,
  publicPreviewUrl,
  resolveAdminPreviewPath,
  type AdminAuditEntry,
  type AdminDashboard,
  type AdminRegistrationToken,
  type AdminSettings,
  type AdminUpload,
  type AdminUser,
  type AdminWebhook,
  type PasteFile,
  type VideoStoryboardManifest,
  type WebhookDelivery,
  type WebhookFailureSummary,
} from '../lib/api'
import ActionConfirmDialog from '../components/ActionConfirmDialog.vue'
import AccentColorDialog from '../components/AccentColorDialog.vue'
import BaseModal from '../components/BaseModal.vue'
import CustomSelect, { type SelectOption } from '../components/CustomSelect.vue'
import FilePreview from '../components/FilePreview.vue'
import InfoTip from '../components/InfoTip.vue'
import LogoDialog from '../components/LogoDialog.vue'
import ShareXBadge from '../components/ShareXBadge.vue'
import StatusBadge, { type StatusVariant } from '../components/StatusBadge.vue'
import { loadAdminScope, peekAdminScope, refreshAdminScopes, updateCachedAdminUploads, type AdminDataSnapshot, type AdminScope } from '../lib/adminData'
import { applyAccent, applyLogo, DEFAULT_ACCENT, effectiveLogo, normalizeHex, presetInnerSvg, type BrandingLogo } from '../lib/branding'
import { computeStoryboardTimestamps, formatMediaTime, prefersReducedMotion, supportsDesktopHover } from '../lib/mediaPreview'
import { usePublicSettings } from '../lib/publicSettings'
import { hasOpenModalDialog, useShortcuts } from '../lib/shortcuts'
import { useNotificationStore } from '../stores/notifications'

const router = useRouter()
const route = useRoute()
const notifications = useNotificationStore()
const tabs = ['Overview', 'Users', 'Uploads', 'Settings', 'Webhooks', 'Audit'] as const
type AdminTab = typeof tabs[number]

const ADMIN_UPLOAD_REFRESH_MS = 20_000
const VISIBILITY_REFRESH_COOLDOWN_MS = 30_000
const HOVER_PREVIEW_DELAY_MS = 100
const HOVER_FRAME_CYCLE_MS = 750
const HOVER_STAGE_WIDTH = 248
const HOVER_STAGE_HEIGHT = 148
const ADMIN_THUMB_CACHE_MAX = 40
const ADMIN_STORYBOARD_CACHE_MAX = 30
const STORYBOARD_NEGATIVE_TTL_MS = 60_000
const DEFAULT_WEBHOOK_EVENTS = 'file.uploaded,file.deleted'

type ConfirmationRequest = {
  title: string
  message: string
  detail?: string
  confirmLabel: string
  success: string
  scopes?: AdminScope[]
  work: () => Promise<unknown>
}

type UploadHoverPreview = {
  upload: AdminUpload
  mode: 'loading' | 'image' | 'storyboard' | 'video-fallback'
  url: string
  ownsUrl: boolean
  name: string
  sizeLabel: string
  x: number
  y: number
  duration: number | null
  frameCount: number
  frameIndex: number
  frameWidth: number
  frameHeight: number
  timestamps: number[]
  loadingStoryboard?: boolean
}

function tabToScope(target: AdminTab): AdminScope {
  return target.toLowerCase() as AdminScope
}

function unitForBytes(bytes: number): 'MB' | 'GB' {
  return bytes > 0 && bytes < 1024 ** 3 ? 'MB' : 'GB'
}

function createSettingsFormState(next: AdminSettings | undefined) {
  return {
    app_name: next?.app_name ?? 'yaemipaste',
    public_title: next?.public_title ?? 'yaemipaste',
    base_api_url: next?.base_api_url ?? '',
    registration_enabled: next?.registration_enabled !== 'false',
    file_size_limit_bytes: Number(next?.file_size_limit_bytes ?? 0) || 0,
    file_size_limit_unlimited: next?.file_size_limit_unlimited === 'true',
    upload_access_mode: next?.upload_access_mode === 'public' ? 'public' as const : 'private' as const,
    passkeys_enabled: next?.passkeys_enabled === 'true',
    turnstile_enabled: next?.turnstile_enabled === 'true',
    turnstile_site_key: next?.turnstile_site_key ?? '',
    // Secrets are intentionally write-only: never repopulate one from the API.
    turnstile_secret_key: '',
    accent_color: next?.accent_color ?? '',
    logo_type: next?.logo_type ?? '',
    logo_preset: next?.logo_preset ?? '',
    branding_logo: next?.branding_logo ?? '',
  }
}

const initialSnapshot = peekAdminScope()
const initialLoadedScopes = new Set<AdminScope>()
if (initialSnapshot.dashboard) initialLoadedScopes.add('overview')
if (initialSnapshot.users) initialLoadedScopes.add('users')
if (initialSnapshot.uploads) initialLoadedScopes.add('uploads')
if (initialSnapshot.settings) initialLoadedScopes.add('settings')
if (initialSnapshot.webhooks || initialSnapshot.deliveries) initialLoadedScopes.add('webhooks')
if (initialSnapshot.audit) initialLoadedScopes.add('audit')

const tab = ref<AdminTab>('Overview')
const adminTabsScroll = ref<HTMLElement | null>(null)
const adminTabsCanScrollLeft = ref(false)
const adminTabsCanScrollRight = ref(false)
const adminTabsHasOverflow = computed(() => adminTabsCanScrollLeft.value || adminTabsCanScrollRight.value)

const loadedScopes = ref<Set<AdminScope>>(initialLoadedScopes)
const loading = ref(false)
const actionBusy = ref(false)
const error = ref('')

const dashboard = ref<AdminDashboard | null>(initialSnapshot.dashboard ?? null)
const users = ref<AdminUser[]>(initialSnapshot.users ?? [])
const uploads = ref<AdminUpload[]>(initialSnapshot.uploads ?? [])
const selectedUploads = ref<Set<string>>(new Set())
const settings = ref<AdminSettings>(initialSnapshot.settings ?? {})
const webhooks = ref<AdminWebhook[]>(initialSnapshot.webhooks ?? [])
const deliveries = ref<WebhookDelivery[]>(initialSnapshot.deliveries ?? [])
const audit = ref<AdminAuditEntry[]>(initialSnapshot.audit ?? [])

const confirmationRequest = ref<ConfirmationRequest | null>(null)
const confirmationAcknowledged = ref(false)
const confirmationBusy = ref(false)

const tokenDialog = ref<{ username: string; token: string; kind: 'upload' | 'registration'; expiresAt: number | null } | null>(null)
const tokenCopied = ref(false)
const copiedUploadPath = ref<string | null>(null)
let copiedUploadTimer: ReturnType<typeof setTimeout> | null = null

const createMode = ref<'user' | 'token'>('user')
const newRegistrationToken = ref({ label: '', ttl_seconds: '86400' })
const registrationTokens = ref<AdminRegistrationToken[]>([])
const registrationTokensLoading = ref(false)
const registrationTokenExpiryOptions: SelectOption[] = [
  { value: '3600', label: '1 hour' },
  { value: '86400', label: '24 hours' },
  { value: '604800', label: '7 days' },
  { value: '2592000', label: '30 days' },
  { value: '0', label: 'Never', hint: 'Until used or revoked' },
]
const activeRegistrationTokenCount = computed(() => registrationTokens.value.filter((token) => token.status === 'available').length)
const hasRegistrationTokenHistory = computed(() => registrationTokens.value.some((token) => token.status !== 'available'))

const newUser = ref({ username: '', password: '', upload_token: '', is_admin: false })
const webhookModalMode = ref<'create' | 'edit' | null>(null)
const editingWebhookId = ref<number | null>(null)
const webhookModalOpen = computed(() => webhookModalMode.value !== null)
const webhookModalForm = ref({ url: '', events: DEFAULT_WEBHOOK_EVENTS.split(','), secret: '', enabled: true })
const webhookModalInitial = ref({ url: '', events: [] as string[], secret: '', enabled: true })
const webhookModalUrlInput = ref<HTMLInputElement | null>(null)
const webhookModalDirty = computed(() => {
  if (!webhookModalOpen.value) return false
  const currentEvents = [...webhookModalForm.value.events].sort().join(',')
  const initialEvents = [...webhookModalInitial.value.events].sort().join(',')
  return webhookModalForm.value.url.trim() !== webhookModalInitial.value.url.trim()
    || currentEvents !== initialEvents
    || webhookModalForm.value.secret !== webhookModalInitial.value.secret
    || webhookModalForm.value.enabled !== webhookModalInitial.value.enabled
})

const initialForm = createSettingsFormState(initialSnapshot.settings)
const settingsForm = ref(initialForm)
const settingsBaseline = ref(JSON.stringify(initialForm))
const settingsDirty = computed(() => JSON.stringify(settingsForm.value) !== settingsBaseline.value)
const fileSizeLimitUnit = ref<'MB' | 'GB'>(unitForBytes(initialForm.file_size_limit_bytes))

const accentDialogOpen = ref(false)
const logoDialogOpen = ref(false)
const currentAccent = computed(() => normalizeHex(settingsForm.value.accent_color) ?? DEFAULT_ACCENT)
const currentLogo = computed(() => effectiveLogo(settingsForm.value, null))

const webhookEventOptions = [
  { value: 'file.uploaded', label: 'File uploaded' },
  { value: 'file.deleted', label: 'File deleted' },
  { value: 'user.created', label: 'User created' },
  { value: 'user.deleted', label: 'User deleted' },
]

const filterText = ref('')
const searchingUploads = ref(false)
let searchIndicatorTimer: ReturnType<typeof setTimeout> | null = null
const filterOwner = ref('')
const filterExpired = ref<'all' | 'expired' | 'active'>('all')

const auditSearch = ref('')
const auditStatusFilter = ref<'all' | 'success' | 'failed'>('all')
const auditStatusOptions: SelectOption[] = [
  { value: 'all', label: 'All statuses' },
  { value: 'success', label: 'Success' },
  { value: 'failed', label: 'Failed' },
]

const PAGE_SIZE = 10
const UPLOAD_PAGE_SIZES = [15, 30, 45] as const
type UploadPageSize = typeof UPLOAD_PAGE_SIZES[number]
const uploadsPageSize = ref<UploadPageSize>(15)
const uploadsActionsOpen = ref(false)

const uploadRowMenuOpen = ref<string | null>(null)
const uploadRowMenuTrigger = ref<HTMLButtonElement | null>(null)
const uploadRowMenuPanel = ref<HTMLElement | null>(null)
const uploadRowMenuStyle = ref<Record<string, string>>({})

const userRowMenuOpen = ref<string | null>(null)
const userRowMenuTrigger = ref<HTMLButtonElement | null>(null)
const userRowMenuPanel = ref<HTMLElement | null>(null)
const userRowMenuStyle = ref<Record<string, string>>({})

const usersTableScroll = ref<HTMLElement | null>(null)
const uploadsTableScroll = ref<HTMLElement | null>(null)
const previewUpload = ref<AdminUpload | null>(null)
const hoverUploadPreview = ref<UploadHoverPreview | null>(null)
const hoverUploadVideoRef = ref<HTMLVideoElement | null>(null)
let hoverShowTimer: ReturnType<typeof setTimeout> | null = null
let hoverCycleTimer: ReturnType<typeof setInterval> | null = null
let hoverAbortController: AbortController | null = null
let hoverToken = 0
let hoverClientX = 0
let hoverClientY = 0
let lastPointerType = 'mouse'
let isUnmounted = false
const adminHoverThumbCache = new Map<string, string>()
const adminHoverStoryboardCache = new Map<string, { manifest: VideoStoryboardManifest; spriteUrl: string | null; cachedAt: number }>()

let refreshSequence = 0
let uploadsRefreshSequence = 0
let registrationTokensSequence = 0
let uploadsRefreshTimer: ReturnType<typeof setInterval> | null = null
let lastAdminMenuOpen = 0
let lastVisibilityRefresh = 0

const currentUser = getAuthUsername()
const { refreshPublicSettings } = usePublicSettings()

useShortcuts([
  {
    keys: 'Mod+S',
    description: 'Save admin settings',
    allowInInput: true,
    when: () => tab.value === 'Settings' && !actionBusy.value && !confirmationRequest.value && !accentDialogOpen.value && !logoDialogOpen.value && !webhookModalOpen.value,
    handler: () => {
      if (settingsDirty.value) void saveSettings()
    },
  },
])

function tabFromRoute(): AdminTab {
  const section = String(route.params.section ?? '').toLowerCase()
  return tabs.find((item) => item.toLowerCase() === section) ?? 'Overview'
}

function selectTab(nextTab: AdminTab) {
  const path = nextTab === 'Overview' ? '/admin' : `/admin/${nextTab.toLowerCase()}`
  if (route.path !== path) void router.push(path)
}

function updateAdminTabsScrollState() {
  const element = adminTabsScroll.value
  if (!element) return
  const maxScrollLeft = Math.max(0, element.scrollWidth - element.clientWidth)
  const scrollLeft = Math.max(0, element.scrollLeft)
  adminTabsCanScrollLeft.value = scrollLeft > 2
  adminTabsCanScrollRight.value = scrollLeft < maxScrollLeft - 2
}

function centerActiveAdminTab() {
  const container = adminTabsScroll.value
  if (!container) return
  const activeBtn = container.querySelector<HTMLElement>('button.active')
  if (activeBtn) {
    activeBtn.scrollIntoView({ inline: 'center', block: 'nearest' })
  }
  updateAdminTabsScrollState()
}

function scrollAdminTabs(direction: -1 | 1) {
  const element = adminTabsScroll.value
  if (!element) return
  const reduceMotion = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  element.scrollBy({
    left: direction * Math.max(140, element.clientWidth * 0.7),
    behavior: reduceMotion ? 'auto' : 'smooth',
  })
}

watch(() => route.params.section, () => {
  tab.value = tabFromRoute()
  void nextTick(centerActiveAdminTab)
}, { immediate: true })

function openAccentDialog() { accentDialogOpen.value = true }
function onAccentSave(hex: string) { settingsForm.value.accent_color = hex; accentDialogOpen.value = false }
function onAccentCancel() { applyAccent(normalizeHex(settingsForm.value.accent_color) ?? null); accentDialogOpen.value = false }
function openLogoDialog() { logoDialogOpen.value = true }
function onLogoSave(logo: BrandingLogo) {
  settingsForm.value.logo_type = logo.type
  settingsForm.value.logo_preset = logo.preset ?? ''
  settingsForm.value.branding_logo = logo.type === 'upload' ? logo.dataUrl ?? '' : ''
  logoDialogOpen.value = false
}
function onLogoCancel() { applyLogo(effectiveLogo(settingsForm.value, null)); logoDialogOpen.value = false }

function webhookEventLabel(event: string): string {
  return webhookEventOptions.find((option) => option.value === event)?.label
    ?? event.replace(/\./g, ' ')
}

const testingWebhookId = ref<number | null>(null)
const dismissingWebhookId = ref<number | 'all' | null>(null)

const enabledWebhookCount = computed(() => (Array.isArray(webhooks.value) ? webhooks.value : []).filter((hook) => hook.enabled).length)

function webhookHealthFromDeliveries(webhookId: number) {
  const rows = deliveries.value.filter((item) => item.webhook_id === webhookId)
  const latestCompleted = rows.find((item) => item.status === 'delivered' || item.status === 'failed')
  const undismissedCount = rows.filter((item) => item.status === 'failed' && !item.dismissed_at).length
  const hook = webhooks.value.find((item) => item.id === webhookId)
  const currentlyFailing = Boolean(hook?.enabled) && latestCompleted?.status === 'failed'
  return {
    currentlyFailing,
    undismissedCount,
    dismissible: undismissedCount > 0 && !currentlyFailing,
  }
}

function webhookUndismissedFailureCount(hook: AdminWebhook): number {
  if (typeof hook.undismissed_failure_count === 'number') return hook.undismissed_failure_count
  return webhookHealthFromDeliveries(hook.id).undismissedCount
}

function webhookCurrentlyFailing(hook: AdminWebhook): boolean {
  if (typeof hook.currently_failing === 'boolean') return hook.currently_failing
  return webhookHealthFromDeliveries(hook.id).currentlyFailing
}

function webhookFailuresDismissible(hook: AdminWebhook): boolean {
  if (typeof hook.failures_dismissible === 'boolean') return hook.failures_dismissible
  return webhookHealthFromDeliveries(hook.id).dismissible
}

const webhookFailureSummary = computed<WebhookFailureSummary>(() => {
  const fromApi = dashboard.value?.webhook_failure_summary
  if (fromApi) return fromApi
  const raw = dashboard.value?.failed_webhook_deliveries
  const failedList = Array.isArray(raw) ? raw.filter((item) => !item.dismissed_at) : []
  const count = failedList.length > 0 ? failedList.length : (typeof raw === 'number' ? raw : 0)
  return {
    failing_webhook_ids: [],
    dismissible_webhook_ids: [],
    active_failing_count: count,
    dismissible_count: 0,
    total_undismissed: count,
    has_orphaned_failures: false,
    can_dismiss_all: false,
    can_dismiss_resolved: false,
  }
})

const orphanedUndismissedFailureCount = computed(() => {
  const fromDeliveries = deliveries.value.filter(
    (item) => item.webhook_id == null && item.status === 'failed' && !item.dismissed_at,
  ).length
  if (fromDeliveries > 0) return fromDeliveries
  return dashboard.value?.webhook_failure_summary?.has_orphaned_failures ? 1 : 0
})

const webhooksTabDismissibleCount = computed(() => {
  const fromHooks = webhooks.value.reduce(
    (sum, hook) => sum + (webhookFailuresDismissible(hook) ? webhookUndismissedFailureCount(hook) : 0),
    0,
  )
  return fromHooks + orphanedUndismissedFailureCount.value
})

function tabCount(item: AdminTab): number | null {
  if (item === 'Users') {
    if (loadedScopes.value.has('users')) return users.value.length
    return dashboard.value ? dashboard.value.user_count : null
  }
  if (item === 'Uploads') {
    if (loadedScopes.value.has('uploads')) return uploads.value.length
    return dashboard.value ? dashboard.value.upload_count : null
  }
  if (item === 'Webhooks') return loadedScopes.value.has('webhooks') ? webhooks.value.length : null
  if (item === 'Audit') return loadedScopes.value.has('audit') ? audit.value.length : null
  return null
}

function lastDeliveryForWebhook(webhookId: number): WebhookDelivery | null {
  return deliveries.value.find((delivery) => delivery.webhook_id === webhookId) ?? null
}

function lastDeliverySummary(webhookId: number): { text: string; tone: 'delivered' | 'failed' | 'pending' | 'empty'; title?: string } {
  const hook = webhooks.value.find((item) => item.id === webhookId)
  const last = lastDeliveryForWebhook(webhookId)
  const status = last?.status ?? hook?.last_delivery_status ?? null
  if (!status) return { text: 'No deliveries yet', tone: 'empty' }
  const timestamp = last ? (last.delivered_at ?? last.created_at) : hook?.last_delivery_at
  const statusCode = last ? last.status_code : hook?.last_delivery_status_code
  const err = last ? last.error : hook?.last_delivery_error
  if (status === 'delivered') {
    return {
      text: `Last: Delivered (${statusCode ?? 200})`,
      tone: 'delivered',
      title: ts(timestamp),
    }
  }
  if (status === 'failed') {
    return {
      text: `Last: Failed (${statusCode ?? 'error'})`,
      tone: 'failed',
      title: err || ts(timestamp),
    }
  }
  return { text: 'Last: Pending', tone: 'pending', title: ts(timestamp) }
}

async function runWebhookTest(hook: AdminWebhook) {
  if (actionBusy.value) return
  testingWebhookId.value = hook.id
  actionBusy.value = true
  error.value = ''
  try {
    const result = await adminTestWebhook(hook.id)
    const refreshed = await refreshAdminScopes(affectedScopes(['webhooks', 'overview', 'audit']), true)
    applySnapshot(refreshed, { resetSettingsIfClean: false })
    notifications.push(
      result.detail || (result.delivered ? 'Webhook test passed' : 'Webhook test failed'),
      result.delivered ? 'success' : 'error',
    )
  } catch (e: any) {
    notifications.push(e?.message ?? 'Could not test webhook', 'error')
  } finally {
    testingWebhookId.value = null
    actionBusy.value = false
  }
}

async function dismissWebhookFailures(webhookId: number) {
  if (actionBusy.value) return
  dismissingWebhookId.value = webhookId
  try {
    await runAction(
      () => adminDismissWebhookFailures(webhookId),
      'Webhook failures dismissed',
      affectedScopes(['webhooks', 'overview', 'audit']),
    )
  } finally {
    dismissingWebhookId.value = null
  }
}

async function dismissResolvedWebhookFailures() {
  if (actionBusy.value) return
  dismissingWebhookId.value = 'all'
  try {
    await runAction(
      () => adminDismissAllWebhookFailures(),
      'Resolved webhook failures dismissed',
      affectedScopes(['webhooks', 'overview', 'audit']),
    )
  } finally {
    dismissingWebhookId.value = null
  }
}

function webhookEndpointLabel(webhookId: number | null): { label: string; title?: string } {
  if (webhookId == null) return { label: '-' }
  const hook = webhooks.value.find((item) => item.id === webhookId)
  if (!hook) return { label: `Endpoint #${webhookId}` }
  try {
    const parsed = new URL(hook.url)
    const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : ''
    const shortPath = path.length > 20 ? `${path.slice(0, 17)}…` : path
    return { label: `${parsed.host}${shortPath}`, title: hook.url }
  } catch {
    return { label: hook.url, title: hook.url }
  }
}

function deliveryStatusVariant(status: string): StatusVariant {
  if (status === 'delivered') return 'enabled'
  if (status === 'failed') return 'error'
  return 'warning'
}

function deliveryStatusLabel(status: string): string {
  if (status === 'delivered') return 'Delivered'
  if (status === 'failed') return 'Failed'
  return 'Pending'
}

function deliveryResultText(delivery: WebhookDelivery): string {
  if (delivery.error) return delivery.error
  if (delivery.status_code !== null && delivery.status_code !== undefined) return `HTTP ${delivery.status_code}`
  return '-'
}

function toggleWebhookModalEvent(eventValue: string, checked: boolean) {
  const current = new Set(webhookModalForm.value.events)
  if (checked) current.add(eventValue)
  else current.delete(eventValue)
  webhookModalForm.value.events = Array.from(current)
}

function openCreateWebhookModal() {
  hideUploadHover()
  const initial = {
    url: '',
    events: DEFAULT_WEBHOOK_EVENTS.split(','),
    secret: '',
    enabled: true,
  }
  editingWebhookId.value = null
  webhookModalForm.value = { ...initial, events: [...initial.events] }
  webhookModalInitial.value = { ...initial, events: [...initial.events] }
  webhookModalMode.value = 'create'
}

function startEditWebhook(hook: AdminWebhook) {
  hideUploadHover()
  const initial = {
    url: hook.url,
    events: [...hook.events],
    secret: '',
    enabled: hook.enabled,
  }
  editingWebhookId.value = hook.id
  webhookModalForm.value = { ...initial, events: [...initial.events] }
  webhookModalInitial.value = { ...initial, events: [...initial.events] }
  webhookModalMode.value = 'edit'
}

function closeWebhookModal() {
  if (actionBusy.value) return
  webhookModalMode.value = null
  editingWebhookId.value = null
}

async function submitWebhookModal() {
  const url = webhookModalForm.value.url.trim()
  const events = [...webhookModalForm.value.events]
  if (!url || !events.length || actionBusy.value) return
  if (webhookModalMode.value === 'edit' && editingWebhookId.value !== null) {
    const id = editingWebhookId.value
    await runAction(async () => {
      await adminUpdateWebhook(id, {
        url,
        events,
        secret: webhookModalForm.value.secret.trim() || undefined,
        enabled: webhookModalForm.value.enabled,
      })
      webhookModalMode.value = null
      editingWebhookId.value = null
    }, 'Webhook updated', affectedScopes(['webhooks', 'overview', 'audit']))
    return
  }
  await runAction(async () => {
    await adminCreateWebhook({
      url,
      events,
      secret: webhookModalForm.value.secret.trim() || undefined,
      enabled: webhookModalForm.value.enabled,
    })
    webhookModalMode.value = null
    editingWebhookId.value = null
  }, 'Webhook created', affectedScopes(['webhooks', 'overview', 'audit']))
}

const previewUploadFile = computed<PasteFile | null>(() => {
  const upload = previewUpload.value
  if (!upload) return null
  return {
    file_name: uploadFileName(upload),
    file_size: upload.size_bytes,
    created_at: upload.created_at ? new Date(upload.created_at * 1000).toISOString() : null,
    expires_at: upload.expires_at ? new Date(upload.expires_at * 1000).toISOString() : null,
  }
})

const pageByTab = ref<Record<string, number>>({
  Users: 1,
  Uploads: 1,
  Webhooks: 1,
  Deliveries: 1,
  Audit: 1,
})

const filteredUploads = computed(() => uploads.value.filter((upload) => {
  const ownerOk = !filterOwner.value || uploadOwner(upload) === filterOwner.value
  const text = filterText.value.trim().toLowerCase()
  const textOk = !text
    || upload.path.toLowerCase().includes(text)
    || uploadFileName(upload).toLowerCase().includes(text)
    || (upload.display_name ?? '').toLowerCase().includes(text)
    || (upload.source ?? '').toLowerCase().includes(text)
    || (upload.content_type ?? '').toLowerCase().includes(text)
  const expiryOk = filterExpired.value === 'all'
    || (filterExpired.value === 'expired' ? upload.expired : !upload.expired)
  return ownerOk && textOk && expiryOk
}))

const hasUploadFilters = computed(() => Boolean(filterText.value.trim() || filterOwner.value || filterExpired.value !== 'all'))

function clearUploadFilters() {
  filterText.value = ''
  filterOwner.value = ''
  filterExpired.value = 'all'
}

watch(filterText, () => {
  searchingUploads.value = true
  if (searchIndicatorTimer) clearTimeout(searchIndicatorTimer)
  searchIndicatorTimer = setTimeout(() => {
    searchingUploads.value = false
    searchIndicatorTimer = null
  }, 240)
})

const ownerFilterOptions = computed<SelectOption[]>(() => {
  const owners = new Set(uploads.value.map((upload) => uploadOwner(upload)).filter(Boolean))
  return [
    { value: '', label: 'All owners' },
    ...Array.from(owners).sort((left, right) => left.localeCompare(right)).map((owner) => ({ value: owner, label: owner })),
  ]
})

const expiryFilterOptions: SelectOption[] = [
  { value: 'all', label: 'All expiry states' },
  { value: 'active', label: 'Active' },
  { value: 'expired', label: 'Expired' },
]

function isAuditFailed(status: string): boolean {
  const normalized = status.trim().toLowerCase()
  return normalized === 'failed' || normalized === 'error' || normalized === 'denied' || normalized === 'rejected'
}

function auditStatusVariant(status: string): StatusVariant {
  if (isAuditFailed(status)) return 'error'
  const normalized = status.trim().toLowerCase()
  if (normalized === 'ok' || normalized === 'success' || normalized === 'succeeded' || normalized === 'allowed') return 'enabled'
  return 'neutral'
}

function auditStatusLabel(status: string): string {
  const normalized = status.trim().toLowerCase()
  if (normalized === 'ok' || normalized === 'success' || normalized === 'succeeded') return 'Success'
  if (isAuditFailed(status)) return 'Failed'
  return status.charAt(0).toUpperCase() + status.slice(1)
}

const filteredAudit = computed(() => {
  const q = auditSearch.value.trim().toLowerCase()
  return audit.value.filter((entry) => {
    const statusOk = auditStatusFilter.value === 'all'
      || (auditStatusFilter.value === 'failed' ? isAuditFailed(entry.status) : !isAuditFailed(entry.status))
    const textOk = !q
      || (entry.actor ?? 'system').toLowerCase().includes(q)
      || entry.action.toLowerCase().includes(q)
      || (entry.target ?? '').toLowerCase().includes(q)
      || (entry.reason ?? '').toLowerCase().includes(q)
      || entry.status.toLowerCase().includes(q)
    return statusOk && textOk
  })
})

const hasAuditFilters = computed(() => Boolean(auditSearch.value.trim() || auditStatusFilter.value !== 'all'))

function clearAuditFilters() {
  auditSearch.value = ''
  auditStatusFilter.value = 'all'
}

const pagedUsers = computed(() => paginate(users.value, 'Users'))
const pagedUploads = computed(() => paginate(filteredUploads.value, 'Uploads', uploadsPageSize.value))
const pagedWebhooks = computed(() => paginate(webhooks.value, 'Webhooks'))
const pagedDeliveries = computed(() => paginate(deliveries.value, 'Deliveries'))
const pagedAudit = computed(() => paginate(filteredAudit.value, 'Audit'))

const activeUserMenuUser = computed(() => users.value.find((user) => user.username === userRowMenuOpen.value) ?? null)
const activeUploadMenuUpload = computed(() => pagedUploads.value.find((upload) => upload.path === uploadRowMenuOpen.value) ?? null)

const usersPageCount = computed(() => pageCount(users.value.length))
const uploadsPageCount = computed(() => pageCount(filteredUploads.value.length, uploadsPageSize.value))
const webhooksPageCount = computed(() => pageCount(webhooks.value.length))
const deliveriesPageCount = computed(() => pageCount(deliveries.value.length))
const auditPageCount = computed(() => pageCount(filteredAudit.value.length))

const allPagedUploadsSelected = computed(
  () => pagedUploads.value.length > 0 && pagedUploads.value.every((upload) => selectedUploads.value.has(upload.path)),
)
const somePagedUploadsSelected = computed(
  () => pagedUploads.value.some((upload) => selectedUploads.value.has(upload.path)),
)
const allFilteredUploadsSelected = computed(
  () => filteredUploads.value.length > 0 && filteredUploads.value.every((upload) => selectedUploads.value.has(upload.path)),
)

const latestUploadDate = computed(() => {
  const latest = uploads.value.reduce<number | null>((value, upload) => (
    upload.created_at && (!value || upload.created_at > value) ? upload.created_at : value
  ), null)
  return latest ? ts(latest) : 'No uploads'
})

const fileSizeIsUnlimited = computed(
  () => settingsForm.value.file_size_limit_unlimited || settingsForm.value.file_size_limit_bytes === 0,
)
const fileSizeLimitMax = computed(() => (fileSizeLimitUnit.value === 'MB' ? 1024 : 100))
const fileSizeLimitValue = computed({
  get: () => {
    if (fileSizeIsUnlimited.value) return 1
    if (fileSizeLimitUnit.value === 'MB') {
      return Math.min(1024, Math.max(1, Math.round(settingsForm.value.file_size_limit_bytes / (1024 ** 2))))
    }
    return Math.min(100, Math.max(1, Number((settingsForm.value.file_size_limit_bytes / (1024 ** 3)).toFixed(2))))
  },
  set: (value: number) => {
    const raw = Number.isFinite(value) ? value : 1
    const clamped = Math.min(fileSizeLimitMax.value, Math.max(1, raw))
    const unitBytes = fileSizeLimitUnit.value === 'MB' ? 1024 ** 2 : 1024 ** 3
    settingsForm.value.file_size_limit_unlimited = false
    settingsForm.value.file_size_limit_bytes = Math.round(clamped * unitBytes)
  },
})

function toggleFileSizeUnlimited() {
  if (fileSizeIsUnlimited.value) {
    settingsForm.value.file_size_limit_unlimited = false
    if (settingsForm.value.file_size_limit_bytes <= 0) {
      settingsForm.value.file_size_limit_bytes = fileSizeLimitUnit.value === 'MB' ? 512 * 1024 ** 2 : 1024 ** 3
    }
  } else {
    settingsForm.value.file_size_limit_unlimited = true
    settingsForm.value.file_size_limit_bytes = 0
  }
}

function setFileSizeUnit(unit: 'MB' | 'GB') {
  fileSizeLimitUnit.value = unit
  if (!fileSizeIsUnlimited.value) {
    const unitBytes = unit === 'MB' ? 1024 ** 2 : 1024 ** 3
    if (unit === 'GB' && settingsForm.value.file_size_limit_bytes < unitBytes) {
      settingsForm.value.file_size_limit_bytes = unitBytes
    } else if (unit === 'MB' && settingsForm.value.file_size_limit_bytes > 1024 * unitBytes) {
      settingsForm.value.file_size_limit_bytes = 1024 * unitBytes
    }
  }
}

function pageCount(total: number, size = PAGE_SIZE): number {
  return Math.max(1, Math.ceil(total / size))
}

function pageFor(key: string, total: number, size = PAGE_SIZE): number {
  const max = pageCount(total, size)
  const current = pageByTab.value[key] ?? 1
  if (current < 1) return 1
  if (current > max) return max
  return current
}

function paginate<T>(items: T[], key: string, size = PAGE_SIZE): T[] {
  const page = pageFor(key, items.length, size)
  return items.slice((page - 1) * size, page * size)
}

function setPage(key: string, next: number, total: number, size = PAGE_SIZE) {
  const clamped = Math.max(1, Math.min(pageCount(total, size), next))
  pageByTab.value = { ...pageByTab.value, [key]: clamped }
}

function pageLabel(key: string, total: number, size = PAGE_SIZE): string {
  if (total === 0) return '0 items'
  const page = pageFor(key, total, size)
  const start = (page - 1) * size + 1
  const end = Math.min(total, page * size)
  return `Showing ${start}-${end} of ${total}`
}

function setUploadsPageSize(size: UploadPageSize) {
  uploadsPageSize.value = size
  setPage('Uploads', 1, filteredUploads.value.length, size)
}

function uploadFileName(upload: AdminUpload): string {
  const fileName = upload.file_name?.trim()
  if (fileName) return fileName
  return upload.path.split('/').filter(Boolean).at(-1) ?? ''
}

function uploadDisplayName(upload: AdminUpload): string {
  return (upload.display_name?.trim() || uploadFileName(upload)).replace(/\.\d{6,}$/, '')
}

function splitUploadDisplayName(upload: AdminUpload): { base: string; ext: string } {
  const name = uploadDisplayName(upload)
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return { base: name, ext: '' }
  return { base: name.slice(0, dot), ext: name.slice(dot) }
}

function isShareXUpload(upload: AdminUpload): boolean {
  return (upload.source ?? '').trim().toLowerCase() === 'sharex'
}

function isEncryptedUpload(upload: AdminUpload): boolean {
  return Boolean(upload.password_salt) || /\.rpenc(?:\.\d{6,})?$/i.test(uploadFileName(upload))
}

function uploadOwner(upload: AdminUpload): string {
  const owner = displayUploaderName(upload.owner ?? upload.uploader)
  return owner.replace(/\s+\(sharex\)$/i, '').trim() || 'Unattributed'
}

function uploadDownloadUrl(upload: AdminUpload): string {
  return publicDownloadUrl(uploadFileName(upload))
}

async function copyUploadLink(upload: AdminUpload) {
  try {
    const fileName = uploadFileName(upload)
    if (!fileName) throw new Error('Missing upload file name')
    await navigator.clipboard.writeText(publicPreviewUrl(fileName))
    copiedUploadPath.value = upload.path
    if (copiedUploadTimer) clearTimeout(copiedUploadTimer)
    copiedUploadTimer = setTimeout(() => {
      if (copiedUploadPath.value === upload.path) copiedUploadPath.value = null
      copiedUploadTimer = null
    }, 1000)
    notifications.push('Preview link copied', 'success')
  } catch {
    notifications.push('Could not copy preview link', 'error')
  }
}

function openUploadPreview(upload: AdminUpload) {
  closeUploadRowMenu()
  hideUploadHover()
  previewUpload.value = upload
}

const IMAGE_EXT_RE = /\.(jpe?g|png|gif|webp|avif|svg|bmp|tiff?|ico)(?:\.\d{6,})?$/i
const VIDEO_EXT_RE = /\.(mp4|webm|mov|avi|mkv|ogv|m4v|3gp)(?:\.\d{6,})?$/i

function isImageUpload(upload: AdminUpload): boolean {
  return (upload.content_type ?? '').toLowerCase().startsWith('image/')
    || IMAGE_EXT_RE.test(uploadDisplayName(upload))
    || IMAGE_EXT_RE.test(uploadFileName(upload))
}

function isVideoUpload(upload: AdminUpload): boolean {
  return (upload.content_type ?? '').toLowerCase().startsWith('video/')
    || VIDEO_EXT_RE.test(uploadDisplayName(upload))
    || VIDEO_EXT_RE.test(uploadFileName(upload))
}

function adminHoverKind(upload: AdminUpload): 'image' | 'video' | 'none' {
  if (isImageUpload(upload)) return 'image'
  if (isVideoUpload(upload)) return 'video'
  return 'none'
}

function adminAuthHeaders(): Record<string, string> {
  const jwt = getAuthJwt().trim()
  return jwt ? { Authorization: `Bearer ${jwt}` } : {}
}

function isAbortError(value: unknown): boolean {
  return (value instanceof DOMException && value.name === 'AbortError')
    || (typeof value === 'object' && value !== null && 'name' in value && (value as { name?: unknown }).name === 'AbortError')
}

function revokeBlobUrl(url: string | null | undefined) {
  if (url && url.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url)
  }
}

function clearUploadHoverObjectUrl(state: { ownsUrl: boolean; url: string } | null) {
  if (state?.ownsUrl) revokeBlobUrl(state.url)
}

function getCachedAdminThumb(path: string): string | undefined {
  const url = adminHoverThumbCache.get(path)
  if (!url) return undefined
  adminHoverThumbCache.delete(path)
  adminHoverThumbCache.set(path, url)
  return url
}

function setCachedAdminThumb(path: string, url: string) {
  const existing = adminHoverThumbCache.get(path)
  if (existing) {
    adminHoverThumbCache.delete(path)
    if (existing !== url) revokeBlobUrl(existing)
  }
  while (adminHoverThumbCache.size >= ADMIN_THUMB_CACHE_MAX) {
    const oldestKey = adminHoverThumbCache.keys().next().value
    if (oldestKey === undefined) break
    const oldestUrl = adminHoverThumbCache.get(oldestKey)
    adminHoverThumbCache.delete(oldestKey)
    revokeBlobUrl(oldestUrl)
  }
  adminHoverThumbCache.set(path, url)
}

function getCachedAdminStoryboard(path: string) {
  const entry = adminHoverStoryboardCache.get(path)
  if (!entry) return undefined
  if (!entry.manifest.supported && Date.now() - entry.cachedAt >= STORYBOARD_NEGATIVE_TTL_MS) {
    adminHoverStoryboardCache.delete(path)
    revokeBlobUrl(entry.spriteUrl)
    return undefined
  }
  adminHoverStoryboardCache.delete(path)
  adminHoverStoryboardCache.set(path, entry)
  return entry
}

function setCachedAdminStoryboard(path: string, manifest: VideoStoryboardManifest, spriteUrl: string | null) {
  const existing = adminHoverStoryboardCache.get(path)
  if (existing) {
    adminHoverStoryboardCache.delete(path)
    if (existing.spriteUrl !== spriteUrl) revokeBlobUrl(existing.spriteUrl)
  }
  while (adminHoverStoryboardCache.size >= ADMIN_STORYBOARD_CACHE_MAX) {
    const oldestKey = adminHoverStoryboardCache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = adminHoverStoryboardCache.get(oldestKey)
    adminHoverStoryboardCache.delete(oldestKey)
    revokeBlobUrl(oldest?.spriteUrl)
  }
  adminHoverStoryboardCache.set(path, { manifest, spriteUrl, cachedAt: Date.now() })
}

function clearAdminHoverCacheEntry(path: string) {
  const thumb = adminHoverThumbCache.get(path)
  if (thumb) {
    adminHoverThumbCache.delete(path)
    revokeBlobUrl(thumb)
  }
  const board = adminHoverStoryboardCache.get(path)
  if (board) {
    adminHoverStoryboardCache.delete(path)
    revokeBlobUrl(board.spriteUrl)
  }
}

function clearAllAdminHoverCaches() {
  for (const url of adminHoverThumbCache.values()) revokeBlobUrl(url)
  adminHoverThumbCache.clear()
  for (const entry of adminHoverStoryboardCache.values()) revokeBlobUrl(entry.spriteUrl)
  adminHoverStoryboardCache.clear()
}

function uploadHoverPosition(clientX: number, clientY: number): { x: number; y: number } {
  if (typeof window === 'undefined') return { x: clientX, y: clientY }
  const cardWidth = 264
  const cardHeight = 224
  const gutter = 12
  const offset = 18
  const preferredX = clientX + offset
  const x = preferredX + cardWidth <= window.innerWidth - gutter
    ? preferredX
    : Math.max(gutter, Math.min(clientX - cardWidth - 12, window.innerWidth - cardWidth - gutter))
  const preferredY = clientY + offset
  const y = preferredY + cardHeight <= window.innerHeight - gutter
    ? preferredY
    : Math.max(gutter, Math.min(clientY - cardHeight - 12, window.innerHeight - cardHeight - gutter))
  return { x, y }
}

const adminHoverFrameViewportStyle = computed<Record<string, string>>(() => {
  const hp = hoverUploadPreview.value
  if (!hp || hp.mode !== 'storyboard' || hp.frameWidth <= 0 || hp.frameHeight <= 0) {
    return { width: `${HOVER_STAGE_WIDTH}px`, height: `${HOVER_STAGE_HEIGHT}px` }
  }
  const scale = Math.min(HOVER_STAGE_WIDTH / hp.frameWidth, HOVER_STAGE_HEIGHT / hp.frameHeight)
  const width = Math.max(48, Math.round(hp.frameWidth * scale))
  const height = Math.max(36, Math.round(hp.frameHeight * scale))
  return { width: `${width}px`, height: `${height}px` }
})

const adminHoverActiveTimeLabel = computed(() => {
  const hp = hoverUploadPreview.value
  if (!hp || hp.frameCount <= 0) return ''
  const currentTs = hp.timestamps[hp.frameIndex]
  const currentLabel = formatMediaTime(currentTs)
  const totalLabel = formatMediaTime(hp.duration)
  if (currentLabel && totalLabel) return `${currentLabel} / ${totalLabel}`
  return totalLabel || currentLabel
})

function stopUploadHoverCycle() {
  if (hoverCycleTimer) {
    clearInterval(hoverCycleTimer)
    hoverCycleTimer = null
  }
}

function startUploadHoverCycle() {
  stopUploadHoverCycle()
  const hp = hoverUploadPreview.value
  if (!hp || hp.frameCount <= 1 || prefersReducedMotion()) return
  hoverCycleTimer = setInterval(() => {
    const current = hoverUploadPreview.value
    if (!current || current.frameCount <= 1) {
      stopUploadHoverCycle()
      return
    }
    const nextIndex = (current.frameIndex + 1) % current.frameCount
    current.frameIndex = nextIndex
    if (current.mode === 'video-fallback' && hoverUploadVideoRef.value) {
      const targetTs = current.timestamps[nextIndex]
      if (typeof targetTs === 'number' && Number.isFinite(targetTs) && hoverUploadVideoRef.value.readyState >= 1) {
        try {
          hoverUploadVideoRef.value.currentTime = targetTs
        } catch {
          // Ignore transient seek errors on partially buffered metadata.
        }
      }
    }
  }, HOVER_FRAME_CYCLE_MS)
}

function onAdminHoverVideoMetadata() {
  const video = hoverUploadVideoRef.value
  const hp = hoverUploadPreview.value
  if (!video || !hp || hp.mode !== 'video-fallback') return
  const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null
  if (dur === null) return
  const stamps = computeStoryboardTimestamps(dur)
  hp.duration = dur
  hp.timestamps = stamps
  hp.frameCount = stamps.length
  hp.frameIndex = 0
  if (typeof stamps[0] === 'number' && stamps[0] > 0) {
    try {
      video.currentTime = stamps[0]
    } catch {
      // Ignore initial seek failure before frame decode.
    }
  }
  startUploadHoverCycle()
}

function isUploadHoverBlocked(): boolean {
  return Boolean(
    uploadRowMenuOpen.value
    || uploadsActionsOpen.value
    || userRowMenuOpen.value
    || previewUpload.value
    || confirmationRequest.value
    || tokenDialog.value
    || webhookModalOpen.value
    || hasOpenModalDialog(),
  )
}

function onUploadLinkPointerEnter(event: PointerEvent) {
  if (event.pointerType) lastPointerType = event.pointerType
  if (event.pointerType === 'touch') hideUploadHover()
}

function onUploadLinkPointerMove(event: PointerEvent) {
  if (event.pointerType) lastPointerType = event.pointerType
  if (event.pointerType === 'touch') {
    hideUploadHover()
    return
  }
  moveUploadHover(event)
}

function showUploadHoverForFocus(upload: AdminUpload, event: FocusEvent) {
  if (!supportsDesktopHover() || lastPointerType === 'touch' || isUploadHoverBlocked()) return
  const target = event.currentTarget
  if (!(target instanceof HTMLElement) || !target.matches(':focus-visible')) return
  const rect = target.getBoundingClientRect()
  scheduleUploadHover(upload, rect.right, rect.top + rect.height / 2)
}

function onAdminWindowKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') hideUploadHover()
}

async function loadAdminImageHover(
  upload: AdminUpload,
  token: number,
  coords: { x: number; y: number },
  signal: AbortSignal,
): Promise<UploadHoverPreview | null> {
  const name = uploadDisplayName(upload)
  const sizeLabel = formatBytes(upload.size_bytes)
  const cached = getCachedAdminThumb(upload.path)
  if (cached) {
    return {
      upload,
      mode: 'image',
      url: cached,
      ownsUrl: false,
      name,
      sizeLabel,
      x: coords.x,
      y: coords.y,
      duration: null,
      frameCount: 1,
      frameIndex: 0,
      frameWidth: 0,
      frameHeight: 0,
      timestamps: [],
    }
  }

  const headers = adminAuthHeaders()
  const ext = name.slice(name.lastIndexOf('.')).toLowerCase()
  const targetUrl = ext === '.svg' || ext === '.ico'
    ? adminUploadContentUrl(upload.path)
    : adminUploadThumbUrl(upload.path)

  const response = await fetch(targetUrl, { cache: 'default', headers, signal })
  if (token !== hoverToken || isUnmounted) return null
  if (response.ok) {
    const blob = await response.blob()
    if (token !== hoverToken || isUnmounted) return null
    if (blob.size > 0) {
      const objectUrl = URL.createObjectURL(blob)
      setCachedAdminThumb(upload.path, objectUrl)
      return {
        upload,
        mode: 'image',
        url: objectUrl,
        ownsUrl: false,
        name,
        sizeLabel,
        x: coords.x,
        y: coords.y,
        duration: null,
        frameCount: 1,
        frameIndex: 0,
        frameWidth: 0,
        frameHeight: 0,
        timestamps: [],
      }
    }
  }
  return null
}

async function loadAdminVideoHover(
  upload: AdminUpload,
  token: number,
  coords: { x: number; y: number },
  signal: AbortSignal,
  onPosterReady?: (state: UploadHoverPreview) => void,
): Promise<UploadHoverPreview | null> {
  const name = uploadDisplayName(upload)
  const sizeLabel = formatBytes(upload.size_bytes)
  const cachedBoard = getCachedAdminStoryboard(upload.path)
  if (cachedBoard) {
    if (cachedBoard.manifest.supported && cachedBoard.manifest.frame_count > 0 && cachedBoard.spriteUrl) {
      return {
        upload,
        mode: 'storyboard',
        url: cachedBoard.spriteUrl,
        ownsUrl: false,
        name,
        sizeLabel,
        x: coords.x,
        y: coords.y,
        duration: cachedBoard.manifest.duration,
        frameCount: cachedBoard.manifest.frame_count,
        frameIndex: 0,
        frameWidth: cachedBoard.manifest.frame_width,
        frameHeight: cachedBoard.manifest.frame_height,
        timestamps: cachedBoard.manifest.timestamps,
      }
    }
    const streamUrl = await adminUploadStreamUrl(upload.path)
    if (token !== hoverToken || isUnmounted) return null
    return {
      upload,
      mode: 'video-fallback',
      url: streamUrl,
      ownsUrl: false,
      name,
      sizeLabel,
      x: coords.x,
      y: coords.y,
      duration: null,
      frameCount: 0,
      frameIndex: 0,
      frameWidth: 0,
      frameHeight: 0,
      timestamps: [],
    }
  }

  const headers = adminAuthHeaders()
  let storyboardSettled = false
  let posterController: AbortController | null = null
  const cachedPoster = getCachedAdminThumb(upload.path)
  if (!cachedPoster && onPosterReady) {
    const localController = new AbortController()
    posterController = localController
    const onOuterAbort = () => localController.abort()
    signal.addEventListener('abort', onOuterAbort, { once: true })
    void (async () => {
      try {
        const thumbResp = await fetch(adminUploadThumbUrl(upload.path), {
          cache: 'default',
          headers,
          signal: localController.signal,
        })
        if (!thumbResp.ok || storyboardSettled || token !== hoverToken || isUnmounted) return
        const blob = await thumbResp.blob()
        if (blob.size <= 0 || storyboardSettled || token !== hoverToken || isUnmounted) return
        const objectUrl = URL.createObjectURL(blob)
        if (storyboardSettled || token !== hoverToken || isUnmounted) {
          URL.revokeObjectURL(objectUrl)
          return
        }
        setCachedAdminThumb(upload.path, objectUrl)
        onPosterReady({
          upload,
          mode: 'image',
          url: objectUrl,
          ownsUrl: false,
          name,
          sizeLabel,
          x: coords.x,
          y: coords.y,
          duration: null,
          frameCount: 1,
          frameIndex: 0,
          frameWidth: 0,
          frameHeight: 0,
          timestamps: [],
          loadingStoryboard: true,
        })
      } catch {
        // Best-effort poster preview while storyboard loads.
      } finally {
        signal.removeEventListener('abort', onOuterAbort)
      }
    })()
  }

  try {
    const manifestResp = await fetch(adminUploadStoryboardUrl(upload.path), { cache: 'no-store', headers, signal })
    if (manifestResp.ok) {
      const manifest = await manifestResp.json() as VideoStoryboardManifest
      if (token !== hoverToken || isUnmounted) return null
      if (manifest.supported && manifest.frame_count > 0 && manifest.sprite_path) {
        posterController?.abort()
        const spriteUrl = resolveAdminPreviewPath(manifest.sprite_path)
        const spriteInit: RequestInit = /[?&]pt=/.test(spriteUrl)
          ? { cache: 'default', signal }
          : { cache: 'default', headers, signal }
        const spriteResp = await fetch(spriteUrl, spriteInit)
        if (spriteResp.ok) {
          const spriteBlob = await spriteResp.blob()
          if (token !== hoverToken || isUnmounted) return null
          if (spriteBlob.size > 0) {
            const objectUrl = URL.createObjectURL(spriteBlob)
            setCachedAdminStoryboard(upload.path, manifest, objectUrl)
            storyboardSettled = true
            return {
              upload,
              mode: 'storyboard',
              url: objectUrl,
              ownsUrl: false,
              name,
              sizeLabel,
              x: coords.x,
              y: coords.y,
              duration: manifest.duration,
              frameCount: manifest.frame_count,
              frameIndex: 0,
              frameWidth: manifest.frame_width,
              frameHeight: manifest.frame_height,
              timestamps: manifest.timestamps,
              loadingStoryboard: false,
            }
          }
        }
      } else if (!manifest.supported) {
        setCachedAdminStoryboard(upload.path, manifest, null)
      }
    }
  } catch (err) {
    if (isAbortError(err)) throw err
  } finally {
    storyboardSettled = true
    posterController?.abort()
  }

  const streamUrl = await adminUploadStreamUrl(upload.path)
  if (token !== hoverToken || isUnmounted) return null
  return {
    upload,
    mode: 'video-fallback',
    url: streamUrl,
    ownsUrl: false,
    name,
    sizeLabel,
    x: coords.x,
    y: coords.y,
    duration: null,
    frameCount: 0,
    frameIndex: 0,
    frameWidth: 0,
    frameHeight: 0,
    timestamps: [],
  }
}

function showUploadHover(upload: AdminUpload, event: MouseEvent) {
  if (!supportsDesktopHover() || lastPointerType === 'touch' || isUploadHoverBlocked()) return
  scheduleUploadHover(upload, event.clientX, event.clientY)
}

function scheduleUploadHover(upload: AdminUpload, clientX: number, clientY: number) {
  if (!supportsDesktopHover() || lastPointerType === 'touch' || isUploadHoverBlocked()) return
  if (hoverShowTimer) {
    clearTimeout(hoverShowTimer)
    hoverShowTimer = null
  }
  stopUploadHoverCycle()
  hoverAbortController?.abort()
  hoverAbortController = null
  hoverToken += 1
  clearUploadHoverObjectUrl(hoverUploadPreview.value)
  hoverUploadPreview.value = null

  if (isEncryptedUpload(upload)) return
  const kind = adminHoverKind(upload)
  if (kind === 'none') return

  hoverClientX = clientX
  hoverClientY = clientY
  const token = ++hoverToken

  hoverShowTimer = setTimeout(async () => {
    hoverShowTimer = null
    if (token !== hoverToken || isUnmounted || isUploadHoverBlocked()) return

    const coords = uploadHoverPosition(hoverClientX, hoverClientY)
    if (kind === 'image') {
      const cached = getCachedAdminThumb(upload.path)
      if (cached) {
        hoverUploadPreview.value = {
          upload,
          mode: 'image',
          url: cached,
          ownsUrl: false,
          name: uploadDisplayName(upload),
          sizeLabel: formatBytes(upload.size_bytes),
          x: coords.x,
          y: coords.y,
          duration: null,
          frameCount: 1,
          frameIndex: 0,
          frameWidth: 0,
          frameHeight: 0,
          timestamps: [],
        }
        return
      }
    } else {
      const cachedBoard = getCachedAdminStoryboard(upload.path)
      if (cachedBoard?.manifest.supported && cachedBoard.manifest.frame_count > 0 && cachedBoard.spriteUrl) {
        hoverUploadPreview.value = {
          upload,
          mode: 'storyboard',
          url: cachedBoard.spriteUrl,
          ownsUrl: false,
          name: uploadDisplayName(upload),
          sizeLabel: formatBytes(upload.size_bytes),
          x: coords.x,
          y: coords.y,
          duration: cachedBoard.manifest.duration,
          frameCount: cachedBoard.manifest.frame_count,
          frameIndex: 0,
          frameWidth: cachedBoard.manifest.frame_width,
          frameHeight: cachedBoard.manifest.frame_height,
          timestamps: cachedBoard.manifest.timestamps,
        }
        startUploadHoverCycle()
        return
      }
    }

    const controller = new AbortController()
    hoverAbortController = controller
    const cachedVideoPoster = kind === 'video' ? getCachedAdminThumb(upload.path) : undefined
    hoverUploadPreview.value = cachedVideoPoster
      ? {
          upload,
          mode: 'image',
          url: cachedVideoPoster,
          ownsUrl: false,
          name: uploadDisplayName(upload),
          sizeLabel: formatBytes(upload.size_bytes),
          x: coords.x,
          y: coords.y,
          duration: null,
          frameCount: 1,
          frameIndex: 0,
          frameWidth: 0,
          frameHeight: 0,
          timestamps: [],
          loadingStoryboard: true,
        }
      : {
          upload,
          mode: 'loading',
          url: '',
          ownsUrl: false,
          name: uploadDisplayName(upload),
          sizeLabel: formatBytes(upload.size_bytes),
          x: coords.x,
          y: coords.y,
          duration: null,
          frameCount: 0,
          frameIndex: 0,
          frameWidth: 0,
          frameHeight: 0,
          timestamps: [],
        }

    const applyUploadHoverState = (next: UploadHoverPreview) => {
      if (token !== hoverToken || isUnmounted || isUploadHoverBlocked()) {
        clearUploadHoverObjectUrl(next)
        return
      }
      const latest = uploadHoverPosition(hoverClientX, hoverClientY)
      next.x = latest.x
      next.y = latest.y
      clearUploadHoverObjectUrl(hoverUploadPreview.value)
      hoverUploadPreview.value = next
      if (next.mode === 'storyboard' && next.frameCount > 1) {
        startUploadHoverCycle()
      }
    }

    try {
      const next = kind === 'image'
        ? await loadAdminImageHover(upload, token, coords, controller.signal)
        : await loadAdminVideoHover(upload, token, coords, controller.signal, applyUploadHoverState)
      if (!next) return
      applyUploadHoverState(next)
    } catch (err) {
      if (isAbortError(err)) return
      if (token === hoverToken) {
        clearUploadHoverObjectUrl(hoverUploadPreview.value)
        hoverUploadPreview.value = null
      }
    } finally {
      if (hoverAbortController === controller) hoverAbortController = null
    }
  }, HOVER_PREVIEW_DELAY_MS)
}

function moveUploadHover(event: MouseEvent) {
  hoverClientX = event.clientX
  hoverClientY = event.clientY
  if (!hoverUploadPreview.value) return
  const { x, y } = uploadHoverPosition(event.clientX, event.clientY)
  hoverUploadPreview.value.x = x
  hoverUploadPreview.value.y = y
}

function hideUploadHover() {
  if (hoverShowTimer) {
    clearTimeout(hoverShowTimer)
    hoverShowTimer = null
  }
  stopUploadHoverCycle()
  hoverAbortController?.abort()
  hoverAbortController = null
  hoverToken += 1
  clearUploadHoverObjectUrl(hoverUploadPreview.value)
  hoverUploadPreview.value = null
}

function closeUploadPreview() {
  previewUpload.value = null
}

function downloadPreviewUpload() {
  if (!previewUpload.value) return
  window.open(uploadDownloadUrl(previewUpload.value), '_blank', 'noopener')
}

function ts(value: number | string | null | undefined): string {
  const formatted = formatTimestamp(value)
  return formatted === 'N/A' ? '-' : formatted
}

function requestConfirmation(request: ConfirmationRequest) {
  hideUploadHover()
  confirmationRequest.value = request
  confirmationAcknowledged.value = false
  confirmationBusy.value = false
}

function closeConfirmation() {
  if (confirmationBusy.value) return
  confirmationRequest.value = null
  confirmationAcknowledged.value = false
}

async function submitConfirmation() {
  const request = confirmationRequest.value
  if (!request || !confirmationAcknowledged.value || confirmationBusy.value) return
  confirmationBusy.value = true
  try {
    await runAction(request.work, request.success, request.scopes)
    confirmationRequest.value = null
    confirmationAcknowledged.value = false
  } finally {
    confirmationBusy.value = false
  }
}

function showTokenDialog(username: string, token: string, options: { kind?: 'upload' | 'registration'; expiresAt?: number | null } = {}) {
  hideUploadHover()
  tokenDialog.value = { username, token, kind: options.kind ?? 'upload', expiresAt: options.expiresAt ?? null }
  tokenCopied.value = false
}

function registrationTokenStatusVariant(token: AdminRegistrationToken): StatusVariant {
  if (token.status === 'available') return 'enabled'
  if (token.status === 'expired') return 'warning'
  if (token.status === 'revoked') return 'error'
  return 'neutral'
}

function registrationTokenStatusLabel(token: AdminRegistrationToken): string {
  return token.status === 'available' ? 'Active' : token.status.charAt(0).toUpperCase() + token.status.slice(1)
}

function registrationTokenSummary(token: AdminRegistrationToken): string {
  const created = `Created ${ts(token.created_at)}`
  if (token.used_by) return `Used by ${token.used_by} · ${created}`
  if (token.status === 'expired') return `Expired ${ts(token.expires_at)} · ${created}`
  if (token.expires_at) return `Expires ${ts(token.expires_at)} · ${created}`
  return `No expiration · ${created}`
}

async function loadRegistrationTokens() {
  const sequence = ++registrationTokensSequence
  registrationTokensLoading.value = true
  try {
    const next = await adminListRegistrationTokens()
    if (sequence !== registrationTokensSequence) return
    registrationTokens.value = next
  } catch (e: any) {
    if (sequence !== registrationTokensSequence) return
    if (tab.value === 'Users') error.value = e.message ?? 'Could not load registration tokens'
  } finally {
    if (sequence === registrationTokensSequence) registrationTokensLoading.value = false
  }
}

function requestRegistrationTokenRevoke(token: AdminRegistrationToken) {
  if (token.status !== 'available') return
  requestConfirmation({
    title: 'Revoke registration token?',
    message: 'This invitation will stop working immediately.',
    detail: token.label,
    confirmLabel: 'Revoke token',
    success: 'Registration token revoked',
    scopes: affectedScopes(['users', 'audit']),
    work: () => adminRevokeRegistrationToken(token.token_ref),
  })
}

function requestRegistrationTokenHistoryClear() {
  if (!hasRegistrationTokenHistory.value) return
  requestConfirmation({
    title: 'Clear token history?',
    message: 'Used, expired, and revoked registration tokens will be removed from this list. Active tokens will stay available.',
    confirmLabel: 'Clear history',
    success: 'Registration token history cleared',
    scopes: affectedScopes(['users', 'audit']),
    work: async () => {
      await adminClearRegistrationTokenHistory()
      await loadRegistrationTokens()
    },
  })
}

async function copyToken() {
  if (!tokenDialog.value) return
  try {
    await navigator.clipboard.writeText(tokenDialog.value.token)
    tokenCopied.value = true
  } catch {
    notifications.push('Could not copy token', 'error')
  }
}

function affectedScopes(candidates: AdminScope[]): AdminScope[] {
  const activeScope = tabToScope(tab.value)
  return candidates.filter((scope) => scope === activeScope || loadedScopes.value.has(scope))
}

function applySnapshot(snapshot: Partial<AdminDataSnapshot>, options: { resetSettingsIfClean?: boolean } = {}) {
  if (snapshot.dashboard !== undefined) {
    dashboard.value = snapshot.dashboard
    loadedScopes.value.add('overview')
  }
  if (Array.isArray(snapshot.users)) {
    users.value = snapshot.users
    loadedScopes.value.add('users')
  }
  if (Array.isArray(snapshot.uploads)) {
    uploads.value = snapshot.uploads
    selectedUploads.value = new Set([...selectedUploads.value].filter((path) => snapshot.uploads!.some((upload) => upload.path === path)))
    loadedScopes.value.add('uploads')
  }
  if (snapshot.settings !== undefined) {
    settings.value = snapshot.settings
    loadedScopes.value.add('settings')
    if (options.resetSettingsIfClean && !settingsDirty.value) {
      const synced = createSettingsFormState(snapshot.settings)
      settingsForm.value = synced
      settingsBaseline.value = JSON.stringify(synced)
      fileSizeLimitUnit.value = unitForBytes(synced.file_size_limit_bytes)
    }
  }
  if (Array.isArray(snapshot.webhooks)) {
    webhooks.value = snapshot.webhooks
    loadedScopes.value.add('webhooks')
  }
  if (Array.isArray(snapshot.deliveries)) {
    deliveries.value = snapshot.deliveries
    loadedScopes.value.add('webhooks')
  }
  if (Array.isArray(snapshot.audit)) {
    audit.value = snapshot.audit
    loadedScopes.value.add('audit')
  }
  void nextTick(updateAdminTabsScrollState)
}

async function loadScope(targetTab: AdminTab, options: { force?: boolean; showLoading?: boolean } = {}) {
  const scope = tabToScope(targetTab)
  const sequence = ++refreshSequence
  if (scope === 'uploads') uploadsRefreshSequence++
  if (options.showLoading && !loadedScopes.value.has(scope)) {
    loading.value = true
  }
  error.value = ''
  try {
    const next = await loadAdminScope(scope, Boolean(options.force))
    if (sequence !== refreshSequence) return
    applySnapshot(next, { resetSettingsIfClean: true })
    if (targetTab === 'Users') await loadRegistrationTokens()
  } catch (e: any) {
    if (sequence === refreshSequence) error.value = e.message ?? 'Could not load admin data'
  } finally {
    if (sequence === refreshSequence) loading.value = false
  }
}

function retryCurrentScope() {
  void loadScope(tab.value, { force: true, showLoading: true })
}

async function refreshUploads() {
  const sequence = ++uploadsRefreshSequence
  try {
    const next = await adminUploads()
    if (sequence !== uploadsRefreshSequence) return
    loadedScopes.value.add('uploads')
    if (sameUploadList(uploads.value, next)) return
    uploads.value = next
    selectedUploads.value = new Set([...selectedUploads.value].filter((path) => next.some((upload) => upload.path === path)))
    updateCachedAdminUploads(next)
    void nextTick(updateAdminTabsScrollState)
  } catch (e) {
    console.error('Admin upload refresh failed', e)
  }
}

function sameUploadList(a: AdminUpload[], b: AdminUpload[]): boolean {
  if (a.length !== b.length) return false
  return a.every((upload, index) => {
    const other = b[index]
    return upload.path === other.path
      && upload.display_name === other.display_name
      && upload.owner === other.owner
      && upload.uploader === other.uploader
      && upload.source === other.source
      && upload.size_bytes === other.size_bytes
      && upload.created_at === other.created_at
      && upload.expires_at === other.expires_at
      && upload.expired === other.expired
  })
}

function discardSettings() {
  const restored = JSON.parse(settingsBaseline.value) as typeof settingsForm.value
  settingsForm.value = restored
  fileSizeLimitUnit.value = unitForBytes(restored.file_size_limit_bytes)
  applyAccent(normalizeHex(restored.accent_color) ?? null)
  applyLogo(effectiveLogo(restored, null))
}

async function saveSettings() {
  if (actionBusy.value) return
  await runAction(async () => {
    const updated = await adminUpdateSettings({
      app_name: settingsForm.value.app_name,
      public_title: settingsForm.value.public_title,
      base_api_url: settingsForm.value.base_api_url,
      registration_enabled: settingsForm.value.registration_enabled,
      file_size_limit_bytes: settingsForm.value.file_size_limit_bytes,
      file_size_limit_unlimited: settingsForm.value.file_size_limit_unlimited,
      upload_access_mode: settingsForm.value.upload_access_mode,
      passkeys_enabled: settingsForm.value.passkeys_enabled,
      turnstile_enabled: settingsForm.value.turnstile_enabled,
      turnstile_site_key: settingsForm.value.turnstile_site_key,
      // An empty password field means retain the server-side secret.
      turnstile_secret_key: settingsForm.value.turnstile_secret_key.trim() || undefined,
      accent_color: settingsForm.value.accent_color,
      logo_type: settingsForm.value.logo_type,
      logo_preset: settingsForm.value.logo_preset,
      branding_logo: settingsForm.value.branding_logo,
    })
    settings.value = updated
    if (settingsForm.value.turnstile_enabled && !updated.turnstile_secret_configured) {
      throw new Error('Turnstile is enabled but no secret key was saved')
    }
    const nextForm = createSettingsFormState(updated)
    settingsForm.value = nextForm
    settingsBaseline.value = JSON.stringify(nextForm)
    await refreshPublicSettings(true)
  }, 'Settings updated', affectedScopes(['settings', 'overview', 'audit']))
}

async function deleteUploadWithConfirmation(upload: AdminUpload) {
  const path = upload.path
  requestConfirmation({
    title: 'Delete upload?',
    message: 'This upload will be permanently removed from the server.',
    detail: uploadDisplayName(upload),
    confirmLabel: 'Delete upload',
    success: 'Upload deleted',
    scopes: affectedScopes(['uploads', 'overview', 'users', 'audit']),
    work: async () => {
      await adminDeleteUpload(path)
      clearAdminHoverCacheEntry(path)
      uploads.value = uploads.value.filter((item) => item.path !== path)
    },
  })
}

async function deleteWebhookWithConfirmation(hook: AdminWebhook) {
  requestConfirmation({
    title: 'Delete webhook?',
    message: 'This endpoint and its delivery history will no longer be managed here.',
    detail: hook.url,
    confirmLabel: 'Delete webhook',
    success: 'Webhook deleted',
    scopes: affectedScopes(['webhooks', 'overview', 'audit']),
    work: async () => {
      await adminDeleteWebhook(hook.id)
      if (editingWebhookId.value === hook.id) closeWebhookModal()
    },
  })
}

async function runAction(
  work: () => Promise<unknown>,
  success: string,
  scopes: AdminScope[] = [tabToScope(tab.value)],
) {
  actionBusy.value = true
  error.value = ''
  try {
    await work()
    const uniqueScopes = Array.from(new Set(scopes))
    if (uniqueScopes.length) {
      const refreshed = await refreshAdminScopes(uniqueScopes, true)
      applySnapshot(refreshed, { resetSettingsIfClean: false })
    }
    if (uniqueScopes.includes('users') && tab.value === 'Users') {
      await loadRegistrationTokens()
    }
    notifications.push(success, 'success')
  } catch (e: any) {
    notifications.push(e.message ?? 'Admin action failed', 'error')
  } finally {
    actionBusy.value = false
  }
}

async function createUser() {
  await runAction(async () => {
    const username = newUser.value.username.trim()
    const result = await adminCreateUser({
      username,
      password: newUser.value.password,
      upload_token: newUser.value.upload_token.trim() || undefined,
      is_admin: newUser.value.is_admin,
    })
    showTokenDialog(username, result.upload_token)
    newUser.value = { username: '', password: '', upload_token: '', is_admin: false }
  }, 'User created', affectedScopes(['users', 'overview', 'audit']))
}

async function createRegistrationToken() {
  await runAction(async () => {
    const result = await adminCreateRegistrationToken({
      label: newRegistrationToken.value.label.trim() || undefined,
      ttl_seconds: Number(newRegistrationToken.value.ttl_seconds),
    })
    showTokenDialog('single-use registration', result.token, { kind: 'registration', expiresAt: result.expires_at })
    newRegistrationToken.value = { label: '', ttl_seconds: '86400' }
  }, 'Registration token created', affectedScopes(['users', 'audit']))
}

async function submitCreateMode() {
  if (actionBusy.value) return
  if (createMode.value === 'token') await createRegistrationToken()
  else await createUser()
}

async function rotateToken(username: string) {
  await runAction(async () => {
    const result = await adminRotateUserToken(username)
    showTokenDialog(username, result.upload_token)
  }, 'Token rotated', affectedScopes(['users', 'audit']))
}

function isCurrentUser(username: string): boolean {
  return Boolean(currentUser) && username.trim().toLowerCase() === currentUser.trim().toLowerCase()
}

function rejectSelfAction(username: string): boolean {
  if (!isCurrentUser(username)) return false
  notifications.push('You cannot modify your own account.', 'error')
  return true
}

function updateUserFromMenu(user: AdminUser, payload: { suspended?: boolean; is_admin?: boolean }, success: string) {
  if (rejectSelfAction(user.username)) {
    closeUserRowMenu(true)
    return
  }
  void runAction(() => adminUpdateUser(user.username, payload), success, affectedScopes(['users', 'overview', 'audit']))
  closeUserRowMenu(true)
}

function toggleSelection(path: string, checked: boolean) {
  const next = new Set(selectedUploads.value)
  if (checked) next.add(path)
  else next.delete(path)
  selectedUploads.value = next
}

function toggleUploadPage(checked: boolean) {
  if (!checked && allFilteredUploadsSelected.value) {
    clearUploadSelection()
    return
  }
  const next = new Set(selectedUploads.value)
  if (checked) {
    for (const upload of pagedUploads.value) next.add(upload.path)
  } else {
    for (const upload of pagedUploads.value) next.delete(upload.path)
  }
  selectedUploads.value = next
}

function selectAllFilteredUploads() {
  selectedUploads.value = new Set(filteredUploads.value.map((upload) => upload.path))
}

function clearUploadSelection() {
  selectedUploads.value = new Set()
}

async function deleteAdminUploads(paths: string[], success: string) {
  uploadsActionsOpen.value = false
  if (!paths.length) return
  requestConfirmation({
    title: success === 'All matching uploads deleted' ? 'Delete all matching uploads?' : 'Delete selected uploads?',
    message: `This will permanently delete ${paths.length} upload${paths.length === 1 ? '' : 's'}.`,
    confirmLabel: 'Delete uploads',
    success,
    scopes: affectedScopes(['uploads', 'overview', 'users', 'audit']),
    work: async () => {
      await adminBulkDeleteUploads(paths, 'PURGE UPLOADS')
      for (const path of paths) clearAdminHoverCacheEntry(path)
      uploads.value = uploads.value.filter((upload) => !paths.includes(upload.path))
      clearUploadSelection()
    },
  })
}

function requestPurgeExpired() {
  uploadsActionsOpen.value = false
  requestConfirmation({
    title: 'Purge expired uploads?',
    message: 'Expired uploads will be permanently removed from storage.',
    confirmLabel: 'Purge expired',
    success: 'Expired uploads purged',
    scopes: affectedScopes(['uploads', 'overview', 'users', 'audit']),
    work: async () => {
      await adminPurgeExpired('PURGE EXPIRED')
      for (const upload of uploads.value) {
        if (upload.expired) clearAdminHoverCacheEntry(upload.path)
      }
      uploads.value = uploads.value.filter((upload) => !upload.expired)
    },
  })
}

function requestUserPurge(username: string) {
  requestConfirmation({
    title: 'Purge user uploads?',
    message: `All uploads owned by ${username} will be permanently removed.`,
    detail: username,
    confirmLabel: 'Purge uploads',
    success: 'Uploads purged',
    scopes: affectedScopes(['users', 'uploads', 'overview', 'audit']),
    work: async () => {
      await adminPurgeUserUploads(username, 'PURGE UPLOADS')
      uploads.value = uploads.value.filter((upload) => upload.owner !== username)
    },
  })
}

function requestUserPurgeFromMenu(username: string) {
  if (!username) return
  requestUserPurge(username)
  void nextTick(() => closeUserRowMenu())
}

function requestUserDelete(username: string) {
  if (rejectSelfAction(username)) return
  requestConfirmation({
    title: 'Delete user?',
    message: `The account and all associated uploads for ${username} will be permanently removed.`,
    detail: username,
    confirmLabel: 'Delete user',
    success: 'User deleted',
    scopes: affectedScopes(['users', 'uploads', 'overview', 'audit']),
    work: async () => {
      await adminDeleteUser(username, 'DELETE USER')
      users.value = users.value.filter((user) => user.username !== username)
      uploads.value = uploads.value.filter((upload) => upload.owner !== username)
    },
  })
}

function refreshAdminWhenVisible() {
  if (document.visibilityState === 'hidden') {
    uploadsActionsOpen.value = false
    closeUploadRowMenu()
    closeUserRowMenu()
    hideUploadHover()
    return
  }
  if (!isOnline.value) return
  const now = Date.now()
  if (now - lastVisibilityRefresh < VISIBILITY_REFRESH_COOLDOWN_MS) return
  lastVisibilityRefresh = now
  if (tab.value === 'Uploads') {
    void refreshUploads()
    return
  }
  if (tab.value !== 'Settings') void loadScope(tab.value, { force: true, showLoading: false })
}

function closeUploadMenusOnOutsidePointer(event: PointerEvent) {
  const target = event.target as Element | null
  if (!target?.closest('.admin-actions-menu')) uploadsActionsOpen.value = false
  if (uploadRowMenuOpen.value && !uploadRowMenuTrigger.value?.contains(target) && !uploadRowMenuPanel.value?.contains(target)) {
    closeUploadRowMenu()
  }
  if (userRowMenuOpen.value && !userRowMenuTrigger.value?.contains(target) && !userRowMenuPanel.value?.contains(target)) {
    closeUserRowMenu()
  }
}

function closeAdminMenusOnUserScroll(event: Event) {
  if (performance.now() - lastAdminMenuOpen < 300) return
  const target = event.target as Element | null
  if (target && target.closest('.admin-actions-menu-panel, .upload-row-menu-panel, .user-row-menu-panel')) return
  uploadsActionsOpen.value = false
  closeUploadRowMenu()
  closeUserRowMenu()
}

function toggleUploadsActions() {
  hideUploadHover()
  uploadsActionsOpen.value = !uploadsActionsOpen.value
  if (uploadsActionsOpen.value) lastAdminMenuOpen = performance.now()
}

function positionAnchoredMenu(trigger: HTMLElement | null, panel: HTMLElement | null, align: 'left' | 'right' = 'left'): Record<string, string> {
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

function positionUploadRowMenu() {
  uploadRowMenuStyle.value = positionAnchoredMenu(uploadRowMenuTrigger.value, uploadRowMenuPanel.value, 'right')
}

function closeUploadRowMenu(restoreFocus = false) {
  uploadRowMenuOpen.value = null
  if (restoreFocus) void nextTick(() => uploadRowMenuTrigger.value?.focus())
}

async function toggleUploadRowMenu(path: string, event: MouseEvent) {
  hideUploadHover()
  if (uploadRowMenuOpen.value === path) {
    closeUploadRowMenu(true)
    return
  }
  closeUserRowMenu()
  uploadRowMenuTrigger.value = event.currentTarget as HTMLButtonElement
  uploadRowMenuOpen.value = path
  lastAdminMenuOpen = performance.now()
  await nextTick()
  positionUploadRowMenu()
  uploadRowMenuPanel.value?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
}

function positionUserRowMenu() {
  userRowMenuStyle.value = positionAnchoredMenu(userRowMenuTrigger.value, userRowMenuPanel.value, 'left')
}

function closeUserRowMenu(restoreFocus = false) {
  userRowMenuOpen.value = null
  if (restoreFocus) void nextTick(() => userRowMenuTrigger.value?.focus())
}

async function toggleUserRowMenu(username: string, event: MouseEvent) {
  if (userRowMenuOpen.value === username) {
    closeUserRowMenu(true)
    return
  }
  closeUploadRowMenu()
  userRowMenuTrigger.value = event.currentTarget as HTMLButtonElement
  userRowMenuOpen.value = username
  lastAdminMenuOpen = performance.now()
  await nextTick()
  positionUserRowMenu()
  userRowMenuPanel.value?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
}

function repositionFloatingMenus() {
  if (userRowMenuOpen.value) positionUserRowMenu()
  if (uploadRowMenuOpen.value) positionUploadRowMenu()
}

watch(() => route.fullPath, () => {
  hideUploadHover()
})

watch(tab, async (nextTab) => {
  closeUserRowMenu()
  closeUploadRowMenu()
  hideUploadHover()
  uploadsActionsOpen.value = false
  error.value = ''
  await nextTick()
  updateAdminTabsScrollState()
  if (nextTab === 'Users') usersTableScroll.value?.scrollTo({ left: 0 })
  if (nextTab === 'Uploads') uploadsTableScroll.value?.scrollTo({ left: 0 })
  const scope = tabToScope(nextTab)
  if (!loadedScopes.value.has(scope)) {
    await loadScope(nextTab, { force: false, showLoading: true })
  } else {
    if (nextTab === 'Users') void loadRegistrationTokens()
    if (nextTab === 'Uploads') void refreshUploads()
  }
})

watch(pagedUsers, (nextUsers) => {
  if (userRowMenuOpen.value && !nextUsers.some((user) => user.username === userRowMenuOpen.value)) closeUserRowMenu()
})

watch(pagedUploads, (nextUploads) => {
  if (uploadRowMenuOpen.value && !nextUploads.some((upload) => upload.path === uploadRowMenuOpen.value)) closeUploadRowMenu()
  if (hoverUploadPreview.value && !nextUploads.some((upload) => upload.path === hoverUploadPreview.value?.upload.path)) {
    hideUploadHover()
  }
})

onMounted(() => {
  void nextTick(centerActiveAdminTab)
  void refreshPublicSettings()
  const activeScope = tabToScope(tab.value)
  if (!loadedScopes.value.has(activeScope)) {
    void loadScope(tab.value, { force: false, showLoading: true })
  } else {
    if (tab.value === 'Users') void loadRegistrationTokens()
    if (tab.value === 'Uploads') void refreshUploads()
  }
  uploadsRefreshTimer = setInterval(() => {
    if (document.visibilityState === 'visible' && isOnline.value && tab.value === 'Uploads') {
      void refreshUploads()
    }
  }, ADMIN_UPLOAD_REFRESH_MS)
  document.addEventListener('visibilitychange', refreshAdminWhenVisible)
  document.addEventListener('pointerdown', closeUploadMenusOnOutsidePointer)
  window.addEventListener('blur', hideUploadHover)
  window.addEventListener('scroll', hideUploadHover, true)
  window.addEventListener('keydown', onAdminWindowKeydown)
  window.addEventListener('resize', repositionFloatingMenus)
  window.addEventListener('resize', updateAdminTabsScrollState)
  window.addEventListener('wheel', closeAdminMenusOnUserScroll, { passive: true, capture: true })
  window.addEventListener('touchmove', closeAdminMenusOnUserScroll, { passive: true, capture: true })
})

onBeforeUnmount(() => {
  isUnmounted = true
  hideUploadHover()
  clearAllAdminHoverCaches()
  document.removeEventListener('visibilitychange', refreshAdminWhenVisible)
  document.removeEventListener('pointerdown', closeUploadMenusOnOutsidePointer)
  window.removeEventListener('blur', hideUploadHover)
  window.removeEventListener('scroll', hideUploadHover, true)
  window.removeEventListener('keydown', onAdminWindowKeydown)
  window.removeEventListener('resize', repositionFloatingMenus)
  window.removeEventListener('resize', updateAdminTabsScrollState)
  window.removeEventListener('wheel', closeAdminMenusOnUserScroll, { capture: true })
  window.removeEventListener('touchmove', closeAdminMenusOnUserScroll, { capture: true })
  if (uploadsRefreshTimer) {
    clearInterval(uploadsRefreshTimer)
    uploadsRefreshTimer = null
  }
  if (copiedUploadTimer) clearTimeout(copiedUploadTimer)
  if (searchIndicatorTimer) clearTimeout(searchIndicatorTimer)
})
</script>

<template>
  <div class="admin-view-content">
    <section class="admin-layout">
      <header class="admin-header">
        <h1>Admin panel</h1>
      </header>

      <div class="admin-tabs-wrap">
        <div class="admin-tabs-row">
          <button
            v-if="adminTabsHasOverflow"
            class="admin-tabs-scroll-button admin-tabs-scroll-button--left"
            type="button"
            aria-label="Scroll admin sections left"
            aria-controls="admin-tabs-scroll"
            :disabled="!adminTabsCanScrollLeft"
            @click="scrollAdminTabs(-1)"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg>
          </button>
          <nav
            id="admin-tabs-scroll"
            ref="adminTabsScroll"
            class="tabs admin-tabs"
            aria-label="Admin sections"
            @scroll="updateAdminTabsScrollState"
          >
            <button
              v-for="item in tabs"
              :key="item"
              :class="{ active: tab === item }"
              :aria-label="item"
              :aria-current="tab === item ? 'page' : undefined"
              type="button"
              @click="selectTab(item)"
            >
              <span>{{ item }}</span>
              <span v-if="tabCount(item) !== null" class="tab-count" aria-hidden="true">{{ tabCount(item) }}</span>
            </button>
          </nav>
          <button
            v-if="adminTabsHasOverflow"
            class="admin-tabs-scroll-button admin-tabs-scroll-button--right"
            type="button"
            aria-label="Scroll admin sections right"
            aria-controls="admin-tabs-scroll"
            :disabled="!adminTabsCanScrollRight"
            @click="scrollAdminTabs(1)"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
          </button>
        </div>
      </div>

      <div class="admin-content-stage">
        <Transition name="admin-content" mode="out-in">
          <div :key="tab" class="admin-content-panel">
            <div v-if="error" class="error-box" role="alert">
              <span>{{ error }}</span>
              <button class="btn-ghost btn-sm" type="button" @click="retryCurrentScope">Retry</button>
            </div>

            <template v-if="tab === 'Overview' && loading && !dashboard">
              <section class="admin-grid" role="status" aria-label="Loading overview">
                <div v-for="n in 4" :key="n" class="metric card skeleton-card">
                  <span class="skeleton skeleton-label"></span>
                  <span class="skeleton skeleton-metric"></span>
                </div>
                <div class="card wide skeleton-card">
                  <div class="skeleton skeleton-heading"></div>
                  <div class="skeleton skeleton-row"></div>
                  <div class="skeleton skeleton-row"></div>
                  <div class="skeleton skeleton-row"></div>
                </div>
              </section>
            </template>

            <div v-else-if="loading && !loadedScopes.has(tabToScope(tab))" class="card skeleton-card" role="status" :aria-label="`Loading ${tab.toLowerCase()}`">
              <div class="skeleton skeleton-heading"></div>
              <div class="skeleton skeleton-row"></div>
              <div class="skeleton skeleton-row"></div>
              <div class="skeleton skeleton-row"></div>
            </div>

            <section v-if="tab === 'Overview' && dashboard" class="admin-grid">
              <div class="metric card">
                <span>Total storage</span>
                <strong>{{ formatBytes(dashboard.total_disk_usage_bytes) }}</strong>
              </div>
              <div class="metric card">
                <span>Uploads</span>
                <strong>{{ dashboard.upload_count }}</strong>
              </div>
              <div class="metric card">
                <span>Users</span>
                <strong>{{ dashboard.user_count }}</strong>
              </div>
              <div class="metric card">
                <span>Admins</span>
                <strong>{{ dashboard.admin_count }}</strong>
              </div>

              <div v-if="dashboard.warnings.length" class="card wide danger-card" role="alert">
                <h2>Warnings</h2>
                <p v-for="warning in dashboard.warnings" :key="warning">{{ warning }}</p>
              </div>

              <div v-if="webhookFailureSummary.total_undismissed > 0 || dashboard.suspended_user_count > 0" class="wide overview-alerts">
                <div
                  v-if="webhookFailureSummary.total_undismissed > 0"
                  class="card alert-banner"
                  :class="webhookFailureSummary.active_failing_count > 0 ? 'is-error' : 'is-warning'"
                  data-testid="overview-webhook-alert"
                >
                  <div>
                    <strong>
                      {{
                        webhookFailureSummary.active_failing_count === 0
                          ? `${webhookFailureSummary.total_undismissed} past webhook ${webhookFailureSummary.total_undismissed === 1 ? 'failure' : 'failures'}`
                          : `${webhookFailureSummary.total_undismissed} failed webhook ${webhookFailureSummary.total_undismissed === 1 ? 'delivery' : 'deliveries'}`
                      }}
                    </strong>
                    <p class="subtle">
                      {{
                        webhookFailureSummary.active_failing_count === 0
                          ? 'Resolved by a newer delivery.'
                          : webhookFailureSummary.dismissible_count > 0
                            ? `${webhookFailureSummary.active_failing_count} active, ${webhookFailureSummary.dismissible_count} resolved.`
                            : 'Still failing. Pass a test to dismiss.'
                      }}
                    </p>
                  </div>
                  <div class="alert-banner-actions">
                    <button
                      class="btn-ghost btn-sm"
                      type="button"
                      data-testid="overview-dismiss-webhook-failures"
                      :disabled="!webhookFailureSummary.can_dismiss_resolved || actionBusy"
                      :title="webhookFailureSummary.can_dismiss_resolved ? 'Dismiss resolved webhook failures' : 'Run a passing test on failing webhooks before dismissing'"
                      @click="dismissResolvedWebhookFailures"
                    >
                      {{
                        dismissingWebhookId === 'all'
                          ? 'Dismissing…'
                          : webhookFailureSummary.active_failing_count > 0 && webhookFailureSummary.dismissible_count > 0
                            ? 'Dismiss resolved'
                            : 'Dismiss'
                      }}
                    </button>
                    <button class="btn-secondary btn-sm" type="button" @click="selectTab('Webhooks')">Inspect webhooks</button>
                  </div>
                </div>
                <div v-if="dashboard.suspended_user_count > 0" class="card alert-banner is-warning">
                  <div>
                    <strong>{{ dashboard.suspended_user_count }} suspended {{ dashboard.suspended_user_count === 1 ? 'account' : 'accounts' }}</strong>
                  </div>
                  <button class="btn-secondary btn-sm" type="button" @click="selectTab('Users')">Manage users</button>
                </div>
              </div>

              <div class="card wide">
                <div class="card-heading">
                  <h2>Recent uploads</h2>
                  <button v-if="dashboard.recent_uploads.length > 6" class="btn-ghost btn-sm" type="button" @click="selectTab('Uploads')">View all uploads</button>
                </div>
                <div class="table-scroll table-surface">
                  <table class="file-table admin-table">
                    <thead>
                      <tr>
                        <th scope="col">File</th>
                        <th scope="col">Owner</th>
                        <th scope="col">Size</th>
                        <th scope="col">Created</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="upload in dashboard.recent_uploads.slice(0, 6)" :key="upload.path">
                        <td>{{ uploadDisplayName(upload) }}</td>
                        <td class="upload-owner-cell">
                          <span>{{ uploadOwner(upload) }}</span>
                          <ShareXBadge v-if="isShareXUpload(upload)" compact />
                        </td>
                        <td>{{ formatBytes(upload.size_bytes) }}</td>
                        <td>{{ ts(upload.created_at) }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <p v-if="!dashboard.recent_uploads.length" class="empty-state">No uploads yet.</p>
              </div>

              <div class="card wide">
                <div class="card-heading">
                  <h2>Recent admin actions</h2>
                  <button v-if="dashboard.recent_audit.length > 6" class="btn-ghost btn-sm" type="button" @click="selectTab('Audit')">View all activity</button>
                </div>
                <div class="table-scroll table-surface">
                  <table class="file-table admin-table">
                    <thead>
                      <tr>
                        <th scope="col">Time</th>
                        <th scope="col">Actor</th>
                        <th scope="col">Action</th>
                        <th scope="col">Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="entry in dashboard.recent_audit.slice(0, 6)" :key="entry.id">
                        <td>{{ ts(entry.created_at) }}</td>
                        <td>{{ entry.actor ?? 'system' }}</td>
                        <td>{{ entry.action }}</td>
                        <td><StatusBadge :variant="auditStatusVariant(entry.status)" :label="auditStatusLabel(entry.status)" /></td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <p v-if="!dashboard.recent_audit.length" class="empty-state">No recent actions.</p>
              </div>
            </section>

            <section v-if="tab === 'Users'" class="stack">
              <div class="card create-user-card">
                <div class="card-heading create-user-heading">
                  <h2>{{ createMode === 'user' ? 'Create user' : 'Registration token' }}</h2>
                  <div class="create-mode-tabs" role="tablist" aria-label="Create user or token">
                    <button class="btn-ghost" :class="{ active: createMode === 'user' }" type="button" role="tab" :aria-selected="createMode === 'user'" @click="createMode = 'user'">User</button>
                    <button class="btn-ghost" :class="{ active: createMode === 'token' }" type="button" role="tab" :aria-selected="createMode === 'token'" @click="createMode = 'token'">Token</button>
                  </div>
                </div>
                <form class="form-grid" @submit.prevent="submitCreateMode">
                  <Transition name="panel-fade" mode="out-in">
                    <div :key="createMode" class="create-mode-panel">
                      <template v-if="createMode === 'user'">
                        <div class="create-user-fields">
                          <label class="field-group" for="create-user-username">
                            <span>Username</span>
                            <input
                              id="create-user-username"
                              v-model="newUser.username"
                              autocomplete="off"
                              data-bwignore="true"
                              data-1p-ignore
                              data-lpignore="true"
                              data-protonpass-ignore="true"
                              data-form-type="other"
                              placeholder="Enter username"
                              required
                            />
                          </label>
                          <label class="field-group" for="create-user-password">
                            <span>Password</span>
                            <input
                              id="create-user-password"
                              v-model="newUser.password"
                              type="text"
                              class="secret-masked"
                              autocomplete="off"
                              spellcheck="false"
                              autocapitalize="off"
                              autocorrect="off"
                              data-bwignore="true"
                              data-1p-ignore
                              data-lpignore="true"
                              data-protonpass-ignore="true"
                              data-form-type="other"
                              placeholder="Enter password"
                              required
                            />
                          </label>
                          <label class="field-group span-2" for="create-user-upload-token">
                            <span>Custom upload token (optional)</span>
                            <input
                              id="create-user-upload-token"
                              v-model="newUser.upload_token"
                              type="text"
                              class="secret-masked"
                              autocomplete="off"
                              spellcheck="false"
                              autocapitalize="off"
                              autocorrect="off"
                              data-bwignore="true"
                              data-1p-ignore
                              data-lpignore="true"
                              data-protonpass-ignore="true"
                              data-form-type="other"
                              placeholder="Leave blank to generate"
                            />
                          </label>
                        </div>
                        <div class="create-user-footer">
                          <label class="inline-check">
                            <input v-model="newUser.is_admin" type="checkbox" />
                            <span>Administrator</span>
                          </label>
                          <button class="btn-primary form-submit-btn" type="submit" :disabled="actionBusy">
                            {{ actionBusy ? 'Creating…' : 'Create user' }}
                          </button>
                        </div>
                      </template>
                      <template v-else>
                        <div class="create-token-fields">
                          <label class="field-group" for="create-token-label">
                            <span>Token label</span>
                            <input
                              id="create-token-label"
                              v-model="newRegistrationToken.label"
                              autocomplete="off"
                              placeholder="e.g. contractor invite"
                            />
                          </label>
                          <div class="field-group">
                            <span class="field-label" aria-hidden="true">Token expiration</span>
                            <CustomSelect
                              v-model="newRegistrationToken.ttl_seconds"
                              label="Token expiration"
                              variant="field"
                              :options="registrationTokenExpiryOptions"
                            />
                          </div>
                          <button class="btn-primary create-token-submit" type="submit" :disabled="actionBusy">
                            {{ actionBusy ? 'Generating…' : 'Generate token' }}
                          </button>
                        </div>
                      </template>
                    </div>
                  </Transition>
                </form>
              </div>

              <div class="card registration-token-list-card">
                <div class="card-heading">
                  <h2>Registration tokens</h2>
                  <div class="registration-token-heading-actions">
                    <span class="registration-token-count"><strong>{{ activeRegistrationTokenCount }}</strong> active</span>
                    <button v-if="hasRegistrationTokenHistory" class="btn-ghost btn-sm" type="button" :disabled="actionBusy" @click="requestRegistrationTokenHistoryClear">Clear history</button>
                  </div>
                </div>
                <div v-if="registrationTokensLoading" class="empty-state registration-token-empty" role="status">Loading tokens…</div>
                <div v-else-if="registrationTokens.length" class="registration-token-list">
                  <article v-for="token in registrationTokens" :key="token.token_ref" class="registration-token-row" :class="`status-${token.status}`">
                    <div class="registration-token-mark" aria-hidden="true">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="9" cy="8" r="3"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0M17 13v7M13.5 16.5h7"/></svg>
                    </div>
                    <div class="registration-token-main">
                      <strong>{{ token.label }}</strong>
                      <span>{{ registrationTokenSummary(token) }}</span>
                    </div>
                    <StatusBadge
                      class="registration-token-badge"
                      :variant="registrationTokenStatusVariant(token)"
                      :label="registrationTokenStatusLabel(token)"
                    />
                    <button v-if="token.status === 'available'" class="btn-ghost btn-sm" type="button" :disabled="actionBusy" :aria-label="`Revoke ${token.label} token`" @click="requestRegistrationTokenRevoke(token)">Revoke</button>
                  </article>
                </div>
                <div v-else class="empty-state registration-token-empty">
                  <strong>No registration tokens yet</strong>
                </div>
              </div>

              <div class="card">
                <h2>Users</h2>
                <div ref="usersTableScroll" class="table-scroll table-surface users-table-scroll">
                  <table class="file-table admin-table users-table">
                    <thead>
                      <tr>
                        <th scope="col">User</th>
                        <th scope="col">Role</th>
                        <th scope="col">Status</th>
                        <th scope="col">Uploads</th>
                        <th scope="col">Storage</th>
                        <th scope="col" class="actions-col">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="user in pagedUsers" :key="user.username">
                        <td class="user-name-cell" data-label="User">
                          <div class="user-name-row">
                            <span>{{ user.username }}</span>
                            <span v-if="isCurrentUser(user.username)" class="user-self-tag">(you)</span>
                          </div>
                          <div class="subtle">{{ user.upload_token_preview ? 'token configured' : 'no token' }}</div>
                        </td>
                        <td data-label="Role">
                          <span class="user-role-text" :class="{ 'is-admin': user.is_admin }">
                            {{ user.is_admin ? 'Admin' : 'Member' }}
                          </span>
                        </td>
                        <td data-label="Status">
                          <span
                            class="user-status-text"
                            :class="user.suspended_at ? 'is-suspended' : 'is-active'"
                            :title="user.suspended_at ? `Suspended ${ts(user.suspended_at)}` : undefined"
                          >
                            {{ user.suspended_at ? 'Suspended' : 'Active' }}
                          </span>
                        </td>
                        <td class="user-uploads-cell" data-label="Uploads">{{ user.upload_count }}</td>
                        <td data-label="Storage">{{ formatBytes(user.disk_usage_bytes) }}</td>
                        <td class="actions user-actions-cell">
                          <div class="user-actions">
                            <button
                              class="btn-ghost user-more"
                              type="button"
                              aria-label="More actions"
                              :aria-controls="`user-actions-${user.username}`"
                              :aria-expanded="userRowMenuOpen === user.username ? 'true' : 'false'"
                              @click="toggleUserRowMenu(user.username, $event)"
                            >
                              <span class="user-more-icon" aria-hidden="true">⋯</span>
                              <span class="user-more-label" aria-hidden="true">More</span>
                            </button>
                            <button
                              class="btn-danger btn-sm"
                              type="button"
                              :disabled="isCurrentUser(user.username) || actionBusy"
                              :title="isCurrentUser(user.username) ? 'You cannot modify your own account' : undefined"
                              @click="requestUserDelete(user.username)"
                            >Delete</button>
                          </div>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <p v-if="!pagedUsers.length && !loading" class="empty-state">No users yet.</p>
                <div class="pagination-bar" aria-label="User pagination">
                  <span>{{ pageLabel('Users', users.length) }}</span>
                  <div>
                    <button class="btn-ghost" type="button" :disabled="pageFor('Users', users.length) <= 1" @click="setPage('Users', pageFor('Users', users.length) - 1, users.length)">Previous</button>
                    <button class="btn-ghost" type="button" :disabled="pageFor('Users', users.length) >= usersPageCount" @click="setPage('Users', pageFor('Users', users.length) + 1, users.length)">Next</button>
                  </div>
                </div>
              </div>

              <Teleport to="body">
                <Transition name="dropdown-fade" @after-leave="userRowMenuStyle = {}">
                  <div
                    v-if="activeUserMenuUser"
                    :key="activeUserMenuUser.username"
                    :id="`user-actions-${activeUserMenuUser.username}`"
                    ref="userRowMenuPanel"
                    class="user-row-menu-panel"
                    :style="userRowMenuStyle"
                    role="group"
                    aria-label="User actions"
                    @keydown.escape.prevent="closeUserRowMenu(true)"
                  >
                    <button
                      class="menu-action"
                      type="button"
                      :disabled="isCurrentUser(activeUserMenuUser.username) || actionBusy"
                      :title="isCurrentUser(activeUserMenuUser.username) ? 'You cannot modify your own account' : undefined"
                      @click="updateUserFromMenu(activeUserMenuUser!, { suspended: !activeUserMenuUser!.suspended_at }, activeUserMenuUser!.suspended_at ? 'User unsuspended' : 'User suspended')"
                    >{{ activeUserMenuUser.suspended_at ? 'Unsuspend' : 'Suspend' }}</button>
                    <button
                      class="menu-action"
                      type="button"
                      :disabled="isCurrentUser(activeUserMenuUser.username) || actionBusy"
                      :title="isCurrentUser(activeUserMenuUser.username) ? 'You cannot modify your own account' : undefined"
                      @click="updateUserFromMenu(activeUserMenuUser!, { is_admin: !activeUserMenuUser!.is_admin }, 'Role updated')"
                    >{{ activeUserMenuUser.is_admin ? 'Demote' : 'Promote' }}</button>
                    <button
                      class="menu-action"
                      type="button"
                      :disabled="actionBusy"
                      @click="rotateToken(activeUserMenuUser!.username); closeUserRowMenu(true)"
                    >Rotate token</button>
                    <button
                      class="menu-action danger"
                      type="button"
                      :disabled="actionBusy"
                      :data-user-name="activeUserMenuUser?.username"
                      @click="requestUserPurgeFromMenu(($event.currentTarget as HTMLButtonElement).dataset.userName ?? '')"
                    >Purge uploads</button>
                  </div>
                </Transition>
              </Teleport>
            </section>

            <section v-if="tab === 'Uploads'" class="stack">
              <div class="card">
                <div class="upload-toolbar">
                  <div class="upload-toolbar-main">
                    <CustomSelect v-model="filterOwner" label="Owner" :options="ownerFilterOptions" />
                    <CustomSelect v-model="filterExpired" label="Expiry" :options="expiryFilterOptions" />
                    <label class="upload-search">
                      <input v-model="filterText" placeholder="" aria-label="Search uploads" />
                      <span v-if="!filterText" class="upload-search-placeholder" aria-hidden="true">Search <strong>{{ uploads.length }}</strong> uploads</span>
                      <svg v-if="searchingUploads" class="search-spinner" aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8" stroke-opacity=".28"/><path d="M20 12a8 8 0 0 0-8-8"/></svg>
                      <button v-else-if="filterText" class="search-clear" type="button" aria-label="Clear search" title="Clear search" @click="filterText = ''">×</button>
                      <svg v-else aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
                    </label>
                  </div>
                </div>

                <div class="upload-list-toolbar">
                  <div class="upload-selection-bar" aria-label="Upload selection">
                    <span class="selection-count">{{ selectedUploads.size }} selected</span>
                    <button
                      v-if="uploadsPageCount > 1 && allPagedUploadsSelected && !allFilteredUploadsSelected"
                      class="select-all-pages"
                      type="button"
                      :disabled="loading || actionBusy"
                      @click="selectAllFilteredUploads"
                    >
                      Select all {{ filteredUploads.length }} uploads
                    </button>
                    <span v-else-if="uploadsPageCount > 1 && allFilteredUploadsSelected" class="all-pages-selected">
                      All {{ filteredUploads.length }} uploads selected
                    </span>
                    <button
                      v-if="selectedUploads.size"
                      class="btn-danger btn-sm"
                      type="button"
                      :disabled="actionBusy"
                      @click="deleteAdminUploads(Array.from(selectedUploads), 'Selected uploads deleted')"
                    >
                      Delete selected
                    </button>
                    <button v-if="selectedUploads.size" class="clear-selection" type="button" @click="clearUploadSelection">
                      Clear
                    </button>
                  </div>
                  <span class="upload-latest">Latest: {{ latestUploadDate }}</span>
                  <div class="upload-table-toolbar">
                    <div class="page-size-wrap">
                      <span class="page-size-label">Per page</span>
                      <div class="page-size-segment" role="group" aria-label="Uploads per page">
                        <button
                          v-for="size in UPLOAD_PAGE_SIZES"
                          :key="size"
                          class="page-size-btn"
                          :class="{ active: uploadsPageSize === size }"
                          :aria-pressed="uploadsPageSize === size ? 'true' : 'false'"
                          type="button"
                          @click="setUploadsPageSize(size)"
                        >
                          {{ size }}
                        </button>
                      </div>
                    </div>
                    <div class="admin-actions-menu">
                      <button
                        class="btn-ghost upload-actions-trigger"
                        type="button"
                        :disabled="!uploads.length || loading || actionBusy"
                        aria-haspopup="menu"
                        :aria-expanded="uploadsActionsOpen ? 'true' : 'false'"
                        @click="toggleUploadsActions"
                      >
                        Actions
                      </button>
                      <Transition name="dropdown-fade">
                        <div v-if="uploadsActionsOpen" class="admin-actions-menu-panel" role="menu">
                          <button class="menu-action" type="button" role="menuitem" :disabled="!selectedUploads.size" @click="deleteAdminUploads(Array.from(selectedUploads), 'Selected uploads deleted')">
                            Delete selected
                          </button>
                          <button class="menu-action danger" type="button" role="menuitem" :disabled="!filteredUploads.length" @click="deleteAdminUploads(filteredUploads.map((upload) => upload.path), 'All matching uploads deleted')">
                            Delete all
                          </button>
                          <button class="menu-action danger" type="button" role="menuitem" @click="requestPurgeExpired">
                            Purge expired
                          </button>
                          <button class="menu-action" type="button" role="menuitem" :disabled="!selectedUploads.size" @click="clearUploadSelection(); uploadsActionsOpen = false">
                            Clear selection
                          </button>
                        </div>
                      </Transition>
                    </div>
                  </div>
                </div>

                <div ref="uploadsTableScroll" class="table-scroll table-surface uploads-table-scroll" @mouseleave="hideUploadHover">
                  <table class="file-table admin-table uploads-table">
                    <thead>
                      <tr>
                        <th scope="col" class="select-col" :class="{ 'selection-disabled': !pagedUploads.length || loading }">
                          <input
                            type="checkbox"
                            :checked="allPagedUploadsSelected"
                            :indeterminate.prop="somePagedUploadsSelected && !allPagedUploadsSelected"
                            :disabled="!pagedUploads.length || loading"
                            aria-label="Select uploads on this page"
                            @change="toggleUploadPage(($event.target as HTMLInputElement).checked)"
                          />
                        </th>
                        <th scope="col">Name</th>
                        <th scope="col">Owner</th>
                        <th scope="col" class="upload-size">Size</th>
                        <th scope="col">Created</th>
                        <th scope="col" class="upload-expires">Expires</th>
                        <th scope="col"><span class="sr-only">Actions</span></th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr
                        v-for="upload in pagedUploads"
                        :key="upload.path"
                      >
                        <td class="select-col"><input type="checkbox" :checked="selectedUploads.has(upload.path)" :aria-label="`Select ${upload.path}`" @change="toggleSelection(upload.path, ($event.target as HTMLInputElement).checked)" /></td>
                        <td class="upload-name-cell">
                          <span class="upload-file-icon" aria-hidden="true">
                            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="13 2 13 9 20 9"/></svg>
                          </span>
                          <button
                            class="upload-name-link"
                            type="button"
                            :aria-label="uploadDisplayName(upload)"
                            :title="uploadDisplayName(upload)"
                            @pointerenter="onUploadLinkPointerEnter"
                            @pointermove="onUploadLinkPointerMove"
                            @pointerleave="hideUploadHover"
                            @mouseenter="showUploadHover(upload, $event)"
                            @mousemove="moveUploadHover"
                            @mouseleave="hideUploadHover"
                            @focus="showUploadHoverForFocus(upload, $event)"
                            @blur="hideUploadHover"
                            @click="openUploadPreview(upload)"
                          >
                            <span class="upload-filename-base">{{ splitUploadDisplayName(upload).base }}</span>
                            <span v-if="splitUploadDisplayName(upload).ext" class="upload-filename-ext">{{ splitUploadDisplayName(upload).ext }}</span>
                          </button>
                        </td>
                        <td class="upload-owner-cell" data-label="Owner">
                          <span>{{ uploadOwner(upload) }}</span>
                          <ShareXBadge v-if="isShareXUpload(upload)" compact />
                        </td>
                        <td class="upload-size" data-label="Size">{{ formatBytes(upload.size_bytes) }}</td>
                        <td data-label="Created">{{ ts(upload.created_at) }}</td>
                        <td class="upload-expires" data-label="Expires">
                          <StatusBadge v-if="upload.expired" variant="warning" label="Expired" />
                          <span v-else>{{ upload.expires_at ? ts(upload.expires_at) : 'Never' }}</span>
                        </td>
                        <td class="upload-row-actions" @pointerenter="hideUploadHover" @mouseenter="hideUploadHover">
                          <a class="btn-ghost upload-action" :href="uploadDownloadUrl(upload)" aria-label="Download">
                            <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                            <span>Download</span>
                          </a>
                          <button class="btn-ghost upload-action" type="button" :aria-label="copiedUploadPath === upload.path ? 'Copied' : 'Copy preview link'" @click="copyUploadLink(upload)">
                            <Transition name="copy-feedback" mode="out-in">
                              <svg v-if="copiedUploadPath === upload.path" key="copied" class="copy-feedback-icon" aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 4 4L19 6"/></svg>
                              <svg v-else key="copy" aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                            </Transition>
                            <span>{{ copiedUploadPath === upload.path ? 'Copied' : 'Copy' }}</span>
                          </button>
                          <div class="upload-row-menu">
                            <button
                              class="btn-ghost upload-more"
                              type="button"
                              aria-label="More"
                              :aria-controls="`upload-actions-${upload.path}`"
                              :aria-expanded="uploadRowMenuOpen === upload.path ? 'true' : 'false'"
                              @pointerenter="hideUploadHover"
                              @mouseenter="hideUploadHover"
                              @click="toggleUploadRowMenu(upload.path, $event)"
                            >⋯</button>
                          </div>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>

                <div v-if="!pagedUploads.length && !loading" class="upload-empty-state">
                  <template v-if="hasUploadFilters">
                    <strong>No matching files</strong>
                    <button class="btn-secondary btn-sm" type="button" @click="clearUploadFilters">Clear filters</button>
                  </template>
                  <template v-else>
                    <strong>No uploads yet</strong>
                  </template>
                </div>

                <div class="pagination-bar" aria-label="Upload pagination">
                  <span>{{ pageLabel('Uploads', filteredUploads.length, uploadsPageSize) }}</span>
                  <div>
                    <button class="btn-ghost" type="button" :disabled="pageFor('Uploads', filteredUploads.length, uploadsPageSize) <= 1" @click="setPage('Uploads', pageFor('Uploads', filteredUploads.length, uploadsPageSize) - 1, filteredUploads.length, uploadsPageSize)">Previous</button>
                    <button class="btn-ghost" type="button" :disabled="pageFor('Uploads', filteredUploads.length, uploadsPageSize) >= uploadsPageCount" @click="setPage('Uploads', pageFor('Uploads', filteredUploads.length, uploadsPageSize) + 1, filteredUploads.length, uploadsPageSize)">Next</button>
                  </div>
                </div>
              </div>

              <Teleport to="body">
                <Transition name="dropdown-fade" @after-leave="uploadRowMenuStyle = {}">
                  <div
                    v-if="activeUploadMenuUpload"
                    :id="`upload-actions-${activeUploadMenuUpload.path}`"
                    ref="uploadRowMenuPanel"
                    class="upload-row-menu-panel"
                    :style="uploadRowMenuStyle"
                    role="menu"
                    aria-label="Upload actions"
                    @keydown.escape.prevent="closeUploadRowMenu(true)"
                  >
                    <button class="menu-action" type="button" role="menuitem" @click="openUploadPreview(activeUploadMenuUpload!)">Preview</button>
                    <button class="menu-action danger" type="button" role="menuitem" @click="deleteUploadWithConfirmation(activeUploadMenuUpload!); closeUploadRowMenu()">Delete</button>
                  </div>
                </Transition>
              </Teleport>
            </section>

            <FilePreview
              v-if="previewUpload && previewUploadFile"
              :file="previewUploadFile"
              :source-url="adminUploadContentUrl(previewUpload.path)"
              :display-name="uploadDisplayName(previewUpload)"
              :mime-type="previewUpload.content_type ?? undefined"
              :password-salt="previewUpload.password_salt ?? undefined"
              @close="closeUploadPreview"
              @download="downloadPreviewUpload"
            />

            <div
              v-if="hoverUploadPreview"
              class="upload-hover-preview"
              :data-hover-mode="hoverUploadPreview.mode"
              :data-frame-index="hoverUploadPreview.frameIndex"
              :data-frame-count="hoverUploadPreview.frameCount"
              :data-storyboard-loading="hoverUploadPreview.loadingStoryboard ? 'true' : undefined"
              :style="{ left: `${hoverUploadPreview.x}px`, top: `${hoverUploadPreview.y}px` }"
            >
              <div class="hover-stage">
                <div v-if="hoverUploadPreview.mode === 'loading'" class="hover-loading">
                  <span class="loading-spinner" aria-hidden="true"></span>
                  <span>Loading preview…</span>
                </div>
                <div
                  v-else-if="hoverUploadPreview.mode === 'storyboard'"
                  class="hover-storyboard-viewport"
                  :style="adminHoverFrameViewportStyle"
                >
                  <img
                    class="hover-storyboard-sprite"
                    :src="hoverUploadPreview.url"
                    :alt="hoverUploadPreview.name"
                    :style="{
                      width: `${hoverUploadPreview.frameCount * 100}%`,
                      transform: `translate3d(-${(hoverUploadPreview.frameIndex / hoverUploadPreview.frameCount) * 100}%, 0, 0)`,
                    }"
                  />
                </div>
                <img
                  v-else-if="hoverUploadPreview.mode === 'image'"
                  class="hover-single-media"
                  :src="hoverUploadPreview.url"
                  :alt="hoverUploadPreview.name"
                />
                <video
                  v-else
                  ref="hoverUploadVideoRef"
                  class="hover-single-media"
                  :src="hoverUploadPreview.url"
                  muted
                  playsinline
                  preload="metadata"
                  @loadedmetadata="onAdminHoverVideoMetadata"
                />
                <span
                  v-if="hoverUploadPreview.loadingStoryboard"
                  class="hover-storyboard-shimmer"
                  aria-hidden="true"
                ></span>
                <div
                  v-if="hoverUploadPreview.mode !== 'loading' && hoverUploadPreview.frameCount > 1"
                  class="hover-progress-overlay"
                  aria-hidden="true"
                >
                  <span v-if="adminHoverActiveTimeLabel" class="hover-time-badge">{{ adminHoverActiveTimeLabel }}</span>
                  <div class="hover-progress-track">
                    <span
                      v-for="idx in hoverUploadPreview.frameCount"
                      :key="idx"
                      class="hover-progress-segment"
                      :class="{
                        active: idx - 1 === hoverUploadPreview.frameIndex,
                        passed: idx - 1 < hoverUploadPreview.frameIndex,
                      }"
                    ></span>
                  </div>
                </div>
              </div>
              <div class="hover-footer">
                <div class="hover-name">{{ hoverUploadPreview.name }}</div>
                <div class="hover-meta">
                  <span>{{ hoverUploadPreview.sizeLabel }}</span>
                  <template v-if="hoverUploadPreview.duration != null">
                    <span aria-hidden="true">·</span>
                    <span>{{ formatMediaTime(hoverUploadPreview.duration) }}</span>
                  </template>
                </div>
              </div>
            </div>

            <form v-if="tab === 'Settings'" class="settings-page" @submit.prevent="saveSettings">
              <div class="settings-groups">
                <section class="settings-group settings-group-branding">
                  <header class="settings-group-heading">
                    <h3>Identity</h3>
                  </header>
                  <div class="settings-fields">
                    <div class="setting-field">
                      <div class="setting-label-row">
                        <span class="setting-label-group">
                          <label for="setting-app-name">App name</label>
                          <InfoTip text="Shown in navigation." />
                        </span>
                      </div>
                      <input id="setting-app-name" v-model="settingsForm.app_name" />
                    </div>
                    <div class="setting-field">
                      <div class="setting-label-row">
                        <span class="setting-label-group">
                          <label for="setting-public-title">Public title</label>
                          <InfoTip text="Shown in browser tabs and share pages." />
                        </span>
                      </div>
                      <input id="setting-public-title" v-model="settingsForm.public_title" />
                    </div>
                    <div class="setting-field span-2">
                      <div class="setting-label-row">
                        <span class="setting-label-group">
                          <label for="setting-base-api-url">Base API URL</label>
                          <InfoTip text="Leave blank to use the default API origin." />
                        </span>
                      </div>
                      <input id="setting-base-api-url" v-model="settingsForm.base_api_url" placeholder="https://papi.example.com" />
                    </div>
                    <div class="branding-field span-2">
                      <div class="branding-field-copy">
                        <span class="setting-label-group">
                          <span>Accent color</span>
                        </span>
                      </div>
                      <button class="branding-accent-btn" type="button" data-testid="accent-open" @click="openAccentDialog">
                        <span class="accent-swatch" :style="{ background: currentAccent }"></span>
                        <code>{{ currentAccent }}</code>
                        <span class="branding-change">Change</span>
                      </button>
                    </div>
                    <div class="branding-field span-2">
                      <div class="branding-field-copy">
                        <span class="setting-label-group">
                          <span>Site logo</span>
                          <InfoTip text="Shown in the sidebar and favicon." />
                        </span>
                      </div>
                      <button class="branding-logo-btn" type="button" data-testid="logo-open" @click="openLogoDialog">
                        <span class="logo-swatch" aria-hidden="true">
                          <img v-if="currentLogo.type === 'upload' && currentLogo.dataUrl" :src="currentLogo.dataUrl" alt="" />
                          <svg v-else viewBox="0 0 24 24" v-html="presetInnerSvg(currentLogo.preset ?? 'trash')"></svg>
                        </span>
                        <span class="logo-swatch-label">{{ currentLogo.type === 'upload' ? 'Uploaded image' : (currentLogo.preset ?? 'Default') }}</span>
                        <span class="branding-change">Change</span>
                      </button>
                    </div>
                  </div>
                </section>

                <section class="settings-group">
                  <header class="settings-group-heading">
                    <h3>Uploads &amp; access</h3>
                  </header>
                  <div class="settings-fields">
                    <div class="setting-slider span-2">
                      <div class="setting-slider-heading">
                        <strong>File size limit</strong>
                        <div class="file-limit-unlimited-control">
                          <span id="limit-unlimited-label">Unlimited</span>
                          <button
                            type="button"
                            class="toggle-switch"
                            role="switch"
                            :aria-checked="fileSizeIsUnlimited ? 'true' : 'false'"
                            aria-labelledby="limit-unlimited-label"
                            @click="toggleFileSizeUnlimited"
                          >
                            <span class="toggle-switch-thumb" aria-hidden="true"></span>
                          </button>
                        </div>
                      </div>
                      <div v-if="!fileSizeIsUnlimited" class="file-limit-body" data-testid="file-limit-body">
                        <div class="file-limit-controls">
                          <div class="file-limit-input-row">
                            <input
                              v-model.number="fileSizeLimitValue"
                              type="number"
                              min="1"
                              :max="fileSizeLimitMax"
                              step="1"
                              :aria-label="fileSizeLimitUnit === 'MB' ? 'Maximum file size in megabytes' : 'Maximum file size in gigabytes'"
                            />
                            <div class="unit-segment" role="group" aria-label="File size unit">
                              <button
                                type="button"
                                :class="{ active: fileSizeLimitUnit === 'MB' }"
                                :aria-pressed="fileSizeLimitUnit === 'MB' ? 'true' : 'false'"
                                @click="setFileSizeUnit('MB')"
                              >MB</button>
                              <button
                                type="button"
                                :class="{ active: fileSizeLimitUnit === 'GB' }"
                                :aria-pressed="fileSizeLimitUnit === 'GB' ? 'true' : 'false'"
                                @click="setFileSizeUnit('GB')"
                              >GB</button>
                            </div>
                          </div>
                        </div>
                        <input
                          v-model.number="fileSizeLimitValue"
                          type="range"
                          min="1"
                          :max="fileSizeLimitMax"
                          step="1"
                          :aria-label="fileSizeLimitUnit === 'MB' ? 'Maximum file size slider in megabytes' : 'Maximum file size slider in gigabytes'"
                        />
                        <div class="range-labels">
                          <span>{{ fileSizeLimitUnit === 'MB' ? '1 MB' : '1 GB' }}</span>
                          <span>{{ fileSizeLimitUnit === 'MB' ? '512 MB' : '50 GB' }}</span>
                          <span>{{ fileSizeLimitUnit === 'MB' ? '1024 MB' : '100 GB' }}</span>
                        </div>
                      </div>
                    </div>

                    <div class="upload-access-control span-2">
                      <strong>Anonymous uploads</strong>
                      <div class="upload-access-toggle" role="group" aria-label="Anonymous upload access">
                        <button :aria-pressed="settingsForm.upload_access_mode === 'private'" :class="{ selected: settingsForm.upload_access_mode === 'private' }" aria-label="Private uploads" type="button" @click="settingsForm.upload_access_mode = 'private'">
                          <strong>Private</strong>
                          <span>Account or token required</span>
                        </button>
                        <button :aria-pressed="settingsForm.upload_access_mode === 'public'" :class="{ selected: settingsForm.upload_access_mode === 'public' }" aria-label="Public uploads" type="button" @click="settingsForm.upload_access_mode = 'public'">
                          <strong>Public</strong>
                          <span>Anyone can upload</span>
                        </button>
                      </div>
                    </div>

                    <div class="setting-toggle-row span-2">
                      <div class="setting-toggle-copy">
                        <strong id="setting-registration-label">Allow new registrations</strong>
                      </div>
                      <div class="setting-toggle-control">
                        <button
                          type="button"
                          class="toggle-switch"
                          role="switch"
                          :aria-checked="settingsForm.registration_enabled ? 'true' : 'false'"
                          aria-labelledby="setting-registration-label"
                          @click="settingsForm.registration_enabled = !settingsForm.registration_enabled"
                        >
                          <span class="toggle-switch-thumb" aria-hidden="true"></span>
                        </button>
                      </div>
                    </div>

                    <div class="setting-toggle-row span-2">
                      <div class="setting-toggle-copy">
                        <strong id="setting-passkeys-label">Enable passkeys</strong>
                      </div>
                      <div class="setting-toggle-control">
                        <button
                          type="button"
                          class="toggle-switch"
                          role="switch"
                          :aria-checked="settingsForm.passkeys_enabled ? 'true' : 'false'"
                          aria-labelledby="setting-passkeys-label"
                          @click="settingsForm.passkeys_enabled = !settingsForm.passkeys_enabled"
                        >
                          <span class="toggle-switch-thumb" aria-hidden="true"></span>
                        </button>
                      </div>
                    </div>

                    <div class="setting-toggle-row span-2">
                      <div class="setting-toggle-copy">
                        <span class="setting-label-group">
                          <strong id="setting-turnstile-label">Enable Turnstile</strong>
                          <InfoTip text="Requires Cloudflare Turnstile on login." />
                        </span>
                      </div>
                      <div class="setting-toggle-control">
                        <button
                          type="button"
                          class="toggle-switch"
                          role="switch"
                          :aria-checked="settingsForm.turnstile_enabled ? 'true' : 'false'"
                          aria-labelledby="setting-turnstile-label"
                          @click="settingsForm.turnstile_enabled = !settingsForm.turnstile_enabled"
                        >
                          <span class="toggle-switch-thumb" aria-hidden="true"></span>
                        </button>
                      </div>
                    </div>

                    <div v-if="settingsForm.turnstile_enabled" class="settings-fields turnstile-keys-fields span-2">
                      <div class="setting-field">
                        <div class="setting-label-row">
                          <label for="setting-turnstile-site-key">Turnstile site key</label>
                        </div>
                        <input
                          id="setting-turnstile-site-key"
                          v-model="settingsForm.turnstile_site_key"
                          autocomplete="off"
                          data-bwignore="true"
                          data-1p-ignore
                          data-lpignore="true"
                          data-protonpass-ignore="true"
                          data-form-type="other"
                          placeholder="0x4AAAAAAA..."
                        />
                      </div>
                      <div class="setting-field">
                        <div class="setting-label-row">
                          <span class="setting-label-group">
                            <label for="setting-turnstile-secret-key">Turnstile secret key</label>
                            <InfoTip test-id="tip-turnstile-secret" text="Write-only and not shown after saving." />
                          </span>
                          <span v-if="settings.turnstile_secret_configured === 'true'" class="field-meta-note">Configured</span>
                        </div>
                        <input
                          id="setting-turnstile-secret-key"
                          v-model="settingsForm.turnstile_secret_key"
                          type="text"
                          class="secret-masked"
                          autocomplete="off"
                          spellcheck="false"
                          autocapitalize="off"
                          autocorrect="off"
                          data-bwignore="true"
                          data-1p-ignore
                          data-lpignore="true"
                          data-protonpass-ignore="true"
                          data-form-type="other"
                          :placeholder="settings.turnstile_secret_configured === 'true' ? 'Replace saved secret key' : 'Enter Cloudflare Turnstile secret key'"
                        />
                      </div>
                    </div>
                  </div>
                </section>
              </div>

              <div class="settings-footer">
                <div class="settings-footer-status">
                  <StatusBadge v-if="settingsDirty" variant="warning" label="Unsaved changes" />
                </div>
                <div class="settings-footer-actions">
                  <button v-if="settingsDirty" class="btn-ghost" type="button" :disabled="actionBusy" @click="discardSettings">Discard</button>
                  <button class="btn-primary" type="submit" :disabled="actionBusy">
                    {{ actionBusy ? 'Saving…' : 'Save settings' }}
                  </button>
                </div>
              </div>
            </form>

            <AccentColorDialog
              :open="accentDialogOpen"
              :initial-hex="currentAccent"
              @save="onAccentSave"
              @cancel="onAccentCancel"
            />
            <LogoDialog
              :open="logoDialogOpen"
              :initial-logo="currentLogo"
              @save="onLogoSave"
              @cancel="onLogoCancel"
            />

            <section v-if="tab === 'Webhooks'" class="stack">
              <div class="card">
                <div class="card-heading webhook-section-heading">
                  <h2>Endpoints</h2>
                  <div class="webhooks-heading-meta">
                    <span class="subtle">{{ enabledWebhookCount }} enabled · {{ webhooks.length - enabledWebhookCount }} disabled</span>
                    <button
                      v-if="webhooksTabDismissibleCount > 0"
                      class="btn-ghost btn-sm"
                      type="button"
                      data-testid="webhooks-dismiss-resolved"
                      :disabled="actionBusy"
                      @click="dismissResolvedWebhookFailures"
                    >
                      {{ dismissingWebhookId === 'all' ? 'Dismissing…' : 'Dismiss resolved' }}
                    </button>
                    <button
                      class="btn-primary btn-sm"
                      type="button"
                      data-testid="webhook-create-open"
                      :disabled="actionBusy"
                      @click="openCreateWebhookModal"
                    >
                      New webhook
                    </button>
                  </div>
                </div>
                <div v-if="orphanedUndismissedFailureCount > 0" class="orphaned-failures-bar" data-testid="orphaned-webhook-failures">
                  <span class="subtle">
                    {{ orphanedUndismissedFailureCount }} failed {{ orphanedUndismissedFailureCount === 1 ? 'delivery' : 'deliveries' }} from deleted endpoints
                  </span>
                  <button
                    class="btn-ghost btn-xs"
                    type="button"
                    :disabled="actionBusy"
                    @click="dismissResolvedWebhookFailures"
                  >
                    Dismiss
                  </button>
                </div>
                <div class="webhook-endpoint-list">
                  <article
                    v-for="hook in pagedWebhooks"
                    :key="hook.id"
                    class="webhook-endpoint"
                    :class="hook.enabled ? 'is-enabled' : 'is-disabled'"
                  >
                    <div class="webhook-endpoint-row">
                      <div class="webhook-endpoint-main">
                        <div class="webhook-endpoint-topline">
                          <StatusBadge
                            :variant="hook.enabled ? 'enabled' : 'disabled'"
                            :label="hook.enabled ? 'Enabled' : 'Disabled'"
                          />
                          <span class="webhook-signing" :class="hook.secret_configured ? 'is-signed' : 'is-unsigned'">
                            {{ hook.secret_configured ? `Signed (${hook.secret_preview || 'configured'})` : 'Unsigned' }}
                          </span>
                          <span
                            class="webhook-last-delivery"
                            :class="`tone-${lastDeliverySummary(hook.id).tone}`"
                            :title="lastDeliverySummary(hook.id).title"
                          >
                            {{ lastDeliverySummary(hook.id).text }}
                          </span>
                          <span
                            v-if="webhookUndismissedFailureCount(hook) > 0"
                            class="webhook-failure-summary"
                            :class="webhookCurrentlyFailing(hook) ? 'is-failing' : 'is-resolved'"
                            data-testid="webhook-failure-state"
                          >
                            {{
                              webhookCurrentlyFailing(hook)
                                ? `${webhookUndismissedFailureCount(hook)} failed · still failing`
                                : `${webhookUndismissedFailureCount(hook)} past ${webhookUndismissedFailureCount(hook) === 1 ? 'failure' : 'failures'}`
                            }}
                          </span>
                        </div>
                        <code class="webhook-url" :title="hook.url">{{ hook.url }}</code>
                        <div class="webhook-event-list" aria-label="Subscribed events">
                          <span v-for="event in hook.events" :key="event" class="webhook-event-chip">{{ webhookEventLabel(event) }}</span>
                        </div>
                      </div>
                      <div class="webhook-endpoint-meta">
                        <div class="webhook-endpoint-actions">
                          <button
                            v-if="hook.enabled"
                            class="btn-secondary btn-sm"
                            type="button"
                            :disabled="actionBusy"
                            @click="runWebhookTest(hook)"
                          >{{ testingWebhookId === hook.id ? 'Testing…' : 'Test' }}</button>
                          <button
                            v-else
                            class="btn-secondary btn-sm"
                            type="button"
                            disabled
                            title="Enable this endpoint to send a test delivery"
                          >Test</button>

                          <button
                            v-if="webhookUndismissedFailureCount(hook) > 0"
                            class="btn-ghost btn-sm"
                            type="button"
                            data-testid="webhook-dismiss-failures"
                            :disabled="actionBusy || !webhookFailuresDismissible(hook)"
                            :title="webhookFailuresDismissible(hook) ? 'Dismiss historical failures' : 'Run a passing test before dismissing'"
                            @click="dismissWebhookFailures(hook.id)"
                          >{{ dismissingWebhookId === hook.id ? 'Dismissing…' : 'Dismiss failures' }}</button>

                          <button
                            class="btn-ghost btn-sm"
                            type="button"
                            :disabled="actionBusy"
                            @click="startEditWebhook(hook)"
                          >Edit</button>

                          <button
                            v-if="hook.enabled"
                            class="btn-ghost btn-sm"
                            type="button"
                            :disabled="actionBusy"
                            @click="runAction(() => adminUpdateWebhook(hook.id, { enabled: false }), 'Webhook updated', affectedScopes(['webhooks', 'overview', 'audit']))"
                          >Disable</button>
                          <button
                            v-else
                            class="btn-secondary btn-sm"
                            type="button"
                            :disabled="actionBusy"
                            @click="runAction(() => adminUpdateWebhook(hook.id, { enabled: true }), 'Webhook updated', affectedScopes(['webhooks', 'overview', 'audit']))"
                          >Enable</button>

                          <button
                            class="btn-danger btn-sm"
                            type="button"
                            :disabled="actionBusy"
                            @click="deleteWebhookWithConfirmation(hook)"
                          >Delete</button>
                        </div>
                      </div>
                    </div>
                  </article>
                </div>
                <p v-if="!pagedWebhooks.length && !loading" class="empty-state">No webhooks configured yet.</p>
                <div class="pagination-bar" aria-label="Webhook pagination">
                  <span>{{ pageLabel('Webhooks', webhooks.length) }}</span>
                  <div>
                    <button class="btn-ghost" type="button" :disabled="pageFor('Webhooks', webhooks.length) <= 1" @click="setPage('Webhooks', pageFor('Webhooks', webhooks.length) - 1, webhooks.length)">Previous</button>
                    <button class="btn-ghost" type="button" :disabled="pageFor('Webhooks', webhooks.length) >= webhooksPageCount" @click="setPage('Webhooks', pageFor('Webhooks', webhooks.length) + 1, webhooks.length)">Next</button>
                  </div>
                </div>
              </div>

              <div class="card">
                <h2>Recent deliveries</h2>
                <div class="table-scroll table-surface webhook-deliveries-scroll">
                  <table class="file-table admin-table webhook-deliveries-table">
                    <thead>
                      <tr>
                        <th scope="col">Time</th>
                        <th scope="col">Endpoint</th>
                        <th scope="col">Event</th>
                        <th scope="col">Status</th>
                        <th scope="col">Result</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="delivery in pagedDeliveries" :key="delivery.id">
                        <td data-label="Time">{{ ts(delivery.created_at) }}</td>
                        <td data-label="Endpoint">
                          <span class="delivery-endpoint" :title="webhookEndpointLabel(delivery.webhook_id).title">
                            {{ webhookEndpointLabel(delivery.webhook_id).label }}
                          </span>
                        </td>
                        <td data-label="Event">
                          <span :title="delivery.event">{{ webhookEventLabel(delivery.event) }}</span>
                        </td>
                        <td data-label="Status">
                          <StatusBadge
                            :variant="deliveryStatusVariant(delivery.status)"
                            :label="deliveryStatusLabel(delivery.status)"
                          />
                        </td>
                        <td data-label="Result">{{ deliveryResultText(delivery) }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <p v-if="!deliveries.length && !loading" class="empty-state">No webhook deliveries recorded yet.</p>
                <div class="pagination-bar" aria-label="Delivery pagination">
                  <span>{{ pageLabel('Deliveries', deliveries.length) }}</span>
                  <div>
                    <button class="btn-ghost" type="button" :disabled="pageFor('Deliveries', deliveries.length) <= 1" @click="setPage('Deliveries', pageFor('Deliveries', deliveries.length) - 1, deliveries.length)">Previous</button>
                    <button class="btn-ghost" type="button" :disabled="pageFor('Deliveries', deliveries.length) >= deliveriesPageCount" @click="setPage('Deliveries', pageFor('Deliveries', deliveries.length) + 1, deliveries.length)">Next</button>
                  </div>
                </div>
              </div>
            </section>

            <section v-if="tab === 'Audit'" class="card">
              <div class="card-heading audit-heading">
                <h2>Audit log</h2>
                <div class="audit-filters">
                  <CustomSelect v-model="auditStatusFilter" label="Status" :options="auditStatusOptions" />
                  <label class="upload-search audit-search">
                    <input v-model="auditSearch" placeholder="" aria-label="Search audit log" />
                    <span v-if="!auditSearch" class="upload-search-placeholder" aria-hidden="true">Search <strong>{{ audit.length }}</strong> entries</span>
                    <button v-if="auditSearch" class="search-clear" type="button" aria-label="Clear search" title="Clear search" @click="auditSearch = ''">×</button>
                    <svg v-else aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
                  </label>
                </div>
              </div>
              <div class="table-scroll table-surface audit-table-scroll">
                <table class="file-table admin-table audit-table">
                  <thead>
                    <tr>
                      <th scope="col">Time</th>
                      <th scope="col">Actor</th>
                      <th scope="col">Action</th>
                      <th scope="col">Target</th>
                      <th scope="col">Status</th>
                      <th scope="col">Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="entry in pagedAudit" :key="entry.id">
                      <td data-label="Time">{{ ts(entry.created_at) }}</td>
                      <td data-label="Actor">{{ entry.actor ?? 'system' }}</td>
                      <td data-label="Action">{{ entry.action }}</td>
                      <td data-label="Target">{{ entry.target ?? '-' }}</td>
                      <td data-label="Status">
                        <StatusBadge :variant="auditStatusVariant(entry.status)" :label="auditStatusLabel(entry.status)" />
                      </td>
                      <td data-label="Reason">{{ entry.reason ?? '-' }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <div v-if="!pagedAudit.length && !loading" class="upload-empty-state">
                <template v-if="hasAuditFilters">
                  <strong>No matching audit entries</strong>
                  <button class="btn-secondary btn-sm" type="button" @click="clearAuditFilters">Clear filters</button>
                </template>
                <template v-else>
                  <strong>No audit entries yet.</strong>
                </template>
              </div>
              <div class="pagination-bar" aria-label="Audit pagination">
                <span>{{ pageLabel('Audit', filteredAudit.length) }}</span>
                <div>
                  <button class="btn-ghost" type="button" :disabled="pageFor('Audit', filteredAudit.length) <= 1" @click="setPage('Audit', pageFor('Audit', filteredAudit.length) - 1, filteredAudit.length)">Previous</button>
                  <button class="btn-ghost" type="button" :disabled="pageFor('Audit', filteredAudit.length) >= auditPageCount" @click="setPage('Audit', pageFor('Audit', filteredAudit.length) + 1, filteredAudit.length)">Next</button>
                </div>
              </div>
            </section>
          </div>
        </Transition>
      </div>
    </section>

    <ActionConfirmDialog
      v-if="confirmationRequest"
      v-model:acknowledged="confirmationAcknowledged"
      :title="confirmationRequest.title"
      :message="confirmationRequest.message"
      :detail="confirmationRequest.detail"
      :confirm-label="confirmationRequest.confirmLabel"
      :busy="confirmationBusy"
      danger
      @close="closeConfirmation"
      @confirm="submitConfirmation"
    />

    <BaseModal
      :open="webhookModalOpen"
      max-width="560px"
      :z-index="430"
      :busy="actionBusy"
      :close-on-backdrop="!webhookModalDirty && !actionBusy"
      :initial-focus-ref="webhookModalUrlInput"
      backdrop-test-id="webhook-modal-backdrop"
      dialog-test-id="webhook-modal"
      dialog-class="webhook-modal"
      aria-labelledby="webhook-modal-title"
      @close="closeWebhookModal"
    >
      <div class="webhook-modal-header">
        <h2 id="webhook-modal-title">{{ webhookModalMode === 'edit' ? 'Edit webhook' : 'Create webhook' }}</h2>
        <button
          class="btn-ghost icon-close"
          type="button"
          :disabled="actionBusy"
          aria-label="Close webhook dialog"
          @click="closeWebhookModal"
        >✕</button>
      </div>
      <form class="form-grid webhook-modal-form" @submit.prevent="submitWebhookModal">
        <label class="field-group" for="webhook-url">
          <span>Endpoint URL</span>
          <input
            id="webhook-url"
            ref="webhookModalUrlInput"
            v-model="webhookModalForm.url"
            type="url"
            autocomplete="off"
            data-bwignore="true"
            data-1p-ignore
            data-lpignore="true"
            data-protonpass-ignore="true"
            data-form-type="other"
            placeholder="https://example.com/webhook"
            required
          />
        </label>
        <fieldset class="webhook-events-fieldset">
          <legend>Subscribed events</legend>
          <div class="webhook-events">
            <label v-for="event in webhookEventOptions" :key="event.value" class="event-option">
              <input
                :checked="webhookModalForm.events.includes(event.value)"
                type="checkbox"
                @change="toggleWebhookModalEvent(event.value, ($event.target as HTMLInputElement).checked)"
              />
              <span>
                <strong>{{ event.label }}</strong>
              </span>
            </label>
          </div>
        </fieldset>
        <div class="field-group">
          <div class="setting-label-row">
            <span class="setting-label-group">
              <label for="webhook-secret">Signing secret (optional)</label>
              <InfoTip text="Write-only HMAC secret used to sign webhook payloads." />
            </span>
          </div>
          <input
            id="webhook-secret"
            v-model="webhookModalForm.secret"
            type="text"
            class="secret-masked"
            autocomplete="off"
            spellcheck="false"
            autocapitalize="off"
            autocorrect="off"
            data-bwignore="true"
            data-1p-ignore
            data-lpignore="true"
            data-protonpass-ignore="true"
            data-form-type="other"
            :placeholder="webhookModalMode === 'edit' ? 'Leave blank to keep current secret' : 'Optional HMAC signing secret'"
          />
        </div>
        <div class="webhook-enable-row">
          <div class="setting-toggle-copy">
            <strong id="webhook-modal-enabled-label">Enabled</strong>
          </div>
          <div class="setting-toggle-control">
            <button
              type="button"
              class="toggle-switch"
              role="switch"
              :aria-checked="webhookModalForm.enabled ? 'true' : 'false'"
              aria-labelledby="webhook-modal-enabled-label"
              @click="webhookModalForm.enabled = !webhookModalForm.enabled"
            >
              <span class="toggle-switch-thumb" aria-hidden="true"></span>
            </button>
          </div>
        </div>
        <div class="webhook-modal-actions">
          <button class="btn-ghost" type="button" :disabled="actionBusy" @click="closeWebhookModal">Cancel</button>
          <button
            class="btn-primary"
            type="submit"
            :disabled="!webhookModalForm.url.trim() || !webhookModalForm.events.length || actionBusy"
          >
            {{
              webhookModalMode === 'edit'
                ? (actionBusy ? 'Saving…' : 'Save changes')
                : (actionBusy ? 'Creating…' : 'Create webhook')
            }}
          </button>
        </div>
      </form>
    </BaseModal>

    <BaseModal
      :open="Boolean(tokenDialog)"
      max-width="460px"
      :z-index="450"
      dialog-class="token-dialog"
      aria-labelledby="token-dialog-title"
      @close="tokenDialog = null"
    >
      <template v-if="tokenDialog">
        <div class="token-dialog-header">
          <div>
            <p class="eyebrow">One-time credential</p>
            <h2 id="token-dialog-title">{{ tokenDialog.kind === 'registration' ? 'Registration token ready' : 'Upload token ready' }}</h2>
          </div>
          <button class="btn-ghost icon-close" type="button" aria-label="Close token dialog" @click="tokenDialog = null">✕</button>
        </div>
        <p class="subtle">{{ tokenDialog.kind === 'registration' ? 'Single-use registration token.' : `Token for ${tokenDialog.username}.` }} Save it now; it will not be shown again.</p>
        <p v-if="tokenDialog.expiresAt" class="subtle token-expiry">Expires {{ ts(tokenDialog.expiresAt) }}</p>
        <code class="token-value">{{ tokenDialog.token }}</code>
        <div class="token-dialog-actions">
          <button class="btn-ghost" type="button" @click="copyToken">{{ tokenCopied ? 'Copied' : 'Copy token' }}</button>
          <button class="btn-primary" type="button" @click="tokenDialog = null">Done</button>
        </div>
      </template>
    </BaseModal>
  </div>
</template>

<style scoped>
.admin-content-stage {
  position: relative;
  display: grid;
  min-width: 0;
  max-width: 100%;
}
.admin-content-stage > * {
  grid-area: 1 / 1;
  min-width: 0;
  max-width: 100%;
}
.admin-content-panel {
  min-width: 0;
  max-width: 100%;
}
.admin-content-enter-active,
.admin-content-leave-active {
  transition: opacity 240ms var(--ease-out), transform 240ms var(--ease-out);
  will-change: opacity, transform;
}
.admin-content-enter-from {
  opacity: 0;
  transform: translateY(8px);
}
.admin-content-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}
@media (prefers-reduced-motion: reduce) {
  .admin-content-enter-active,
  .admin-content-leave-active {
    transition: none;
  }
}

.admin-layout {
  max-width: 100%;
  width: 100%;
  min-width: 0;
  margin: 0;
}
.admin-header {
  position: relative;
  display: flex;
  justify-content: space-between;
  gap: var(--space-4);
  align-items: center;
  margin-bottom: var(--space-4);
  padding: 0;
  border: 0;
  background: transparent;
  box-shadow: none;
}
.admin-header h1 {
  margin: 0;
  font-size: var(--fs-h1);
  line-height: 1.2;
}

.admin-tabs-wrap {
  min-width: 0;
}
.admin-tabs-row {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: 20px;
}
.admin-tabs {
  flex: 1 1 auto;
  min-width: 0;
  margin: 0;
  max-width: 100%;
  overflow-x: auto;
  scroll-behavior: smooth;
  overscroll-behavior-x: contain;
  scrollbar-width: none;
  border-color: color-mix(in srgb, var(--border2) 70%, transparent);
  background: transparent;
  box-shadow: none;
}
.admin-tabs::-webkit-scrollbar {
  display: none;
}
.admin-tabs button {
  position: relative;
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: max-content;
  overflow: visible;
  white-space: nowrap;
}
.admin-tabs button.active::after {
  content: "";
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: 0;
  height: 2px;
  border-radius: 2px;
  background: var(--accent);
}
.tab-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: var(--radius-xs);
  background: var(--bg2);
  color: var(--text3);
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.admin-tabs button.active .tab-count {
  color: var(--text2);
}
.admin-tabs-scroll-button {
  display: inline-flex;
  flex: none;
  width: 32px;
  height: 40px;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text3);
  box-shadow: none;
  transition: opacity var(--duration-fast) var(--ease-out), background var(--duration-base) var(--ease-out), color var(--duration-base) var(--ease-out);
}
.admin-tabs-scroll-button:not(:disabled):hover,
.admin-tabs-scroll-button:not(:disabled):focus-visible {
  background: color-mix(in srgb, var(--accent) 10%, transparent);
  color: var(--text);
}
.admin-tabs-scroll-button:not(:disabled):focus-visible {
  outline: 2px solid color-mix(in srgb, var(--accent) 60%, transparent);
  outline-offset: 2px;
}
.admin-tabs-scroll-button:disabled {
  color: var(--text3);
  opacity: 0.3;
  cursor: default;
}
.admin-tabs-scroll-button svg {
  width: 15px;
  height: 15px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.admin-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--space-3);
}
.metric {
  display: grid;
  gap: var(--space-2);
}
.metric span {
  color: var(--text2);
  font-size: var(--fs-xs);
}
.metric strong {
  color: var(--text);
  font-size: var(--fs-h1);
  font-weight: 600;
}
.wide {
  grid-column: 1 / -1;
}
.overview-alerts {
  display: grid;
  gap: var(--space-2);
}
.alert-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
  flex-wrap: wrap;
}
.alert-banner.is-error {
  border-color: var(--error-border);
  background: color-mix(in srgb, var(--danger-bg) 55%, var(--surface));
}
.alert-banner.is-warning {
  border-color: var(--amber-border);
  background: color-mix(in srgb, var(--amber-bg) 55%, var(--surface));
}
.alert-banner strong {
  display: block;
  margin-bottom: 2px;
  color: var(--text);
  font-size: var(--fs-sm);
}
.alert-banner-actions {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.skeleton-card {
  display: grid;
  gap: var(--space-3);
}
.skeleton {
  border-radius: var(--radius-sm);
  background: linear-gradient(
    90deg,
    color-mix(in srgb, var(--surface2) 70%, var(--bg)) 25%,
    color-mix(in srgb, var(--surface2) 95%, var(--text3) 8%) 50%,
    color-mix(in srgb, var(--surface2) 70%, var(--bg)) 75%
  );
  background-size: 200% 100%;
  animation: admin-shimmer 1.4s ease-in-out infinite;
}
.skeleton-label { width: 52%; height: 12px; }
.skeleton-metric { width: 70%; height: 28px; }
.skeleton-heading { width: 180px; height: 20px; }
.skeleton-row { width: 100%; height: 38px; }
@keyframes admin-shimmer {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}
@media (prefers-reduced-motion: reduce) {
  .skeleton { animation: none; }
}

.stack {
  display: grid;
  gap: var(--space-3);
}
.form-grid {
  display: grid;
  gap: var(--space-3);
}
.create-mode-panel {
  display: grid;
  gap: var(--space-3);
}
.form-submit-btn {
  justify-self: start;
  height: 40px;
  min-height: 40px;
  min-width: 156px;
}
.create-user-card {
  display: grid;
  gap: var(--space-3);
}
.create-user-heading {
  margin-bottom: 0;
}
.create-mode-tabs {
  display: inline-flex;
  width: fit-content;
  gap: var(--space-1);
  padding: 3px;
  border: 1px solid var(--border2);
  border-radius: var(--radius-md);
  background: var(--bg);
}
.create-mode-tabs button {
  min-width: 84px;
  min-height: 32px;
  border-color: transparent;
}
.create-mode-tabs button.active {
  border-color: var(--border2);
  background: var(--surface2);
  color: var(--text);
}
.create-user-fields {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-3);
}
.create-user-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-3);
}
.create-token-fields {
  display: grid;
  grid-template-columns: minmax(0, 1.2fr) minmax(200px, 0.9fr) auto;
  align-items: end;
  gap: var(--space-3);
}
.create-token-submit {
  height: 40px;
  min-height: 40px;
  min-width: 156px;
  align-self: end;
}
.field-group {
  display: grid;
  gap: var(--space-1);
  margin: 0;
}
.field-group > span,
.field-group > .field-label {
  display: block;
  color: var(--text);
  font-size: var(--fs-sm);
  font-weight: 500;
  line-height: 1.35;
}
.create-user-card .field-group > input {
  width: 100%;
  height: 40px;
  min-height: 40px;
  padding: 0 12px;
  box-sizing: border-box;
}
.token-help {
  margin: 0;
}

.registration-token-list-card { display: grid; gap: var(--space-3); }
.registration-token-heading-actions {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}
.registration-token-count {
  color: var(--text2);
  font-size: var(--fs-xs);
}
.registration-token-count strong { color: var(--text); font-variant-numeric: tabular-nums; }
.registration-token-list { display: grid; gap: var(--space-2); }
.registration-token-row {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto auto;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--surface2) 48%, transparent);
}
.registration-token-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border-radius: var(--radius-sm);
  background: var(--surface2);
  color: var(--text2);
}
.registration-token-mark svg { width: 19px; height: 19px; }
.registration-token-main { min-width: 0; display: grid; gap: 3px; }
.registration-token-main strong { overflow: hidden; color: var(--text); font-size: var(--fs-sm); text-overflow: ellipsis; white-space: nowrap; }
.registration-token-main span { overflow: hidden; color: var(--text2); font-size: var(--fs-xs); text-overflow: ellipsis; white-space: nowrap; }
.registration-token-row.status-expired,
.registration-token-row.status-revoked { opacity: .78; }
.registration-token-empty {
  display: grid;
  gap: 2px;
}
.registration-token-empty strong { color: var(--text); font-size: var(--fs-sm); }
.registration-token-empty span { color: var(--text2); }

.user-name-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.user-self-tag {
  color: var(--text3);
  font-size: var(--fs-xs);
  font-weight: 500;
}
.user-role-text {
  color: var(--text2);
  font-size: var(--fs-sm);
  font-weight: 500;
}
.user-role-text.is-admin {
  color: var(--text);
  font-weight: 600;
}
.user-status-text {
  color: var(--text2);
  font-size: var(--fs-sm);
  font-weight: 500;
}
.user-status-text.is-active {
  color: var(--text);
}
.user-status-text.is-suspended {
  color: var(--red);
  font-weight: 600;
}
.user-actions {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-2);
  min-width: 124px;
}
.users-table th.actions-col,
.users-table td.user-actions-cell {
  text-align: right;
  padding-right: var(--space-3);
  width: 1%;
  white-space: nowrap;
}
.user-actions-cell {
  display: table-cell;
  vertical-align: middle;
}
.user-more {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding-inline: var(--space-2);
  min-width: 36px;
  min-height: 34px;
  border-radius: var(--radius-sm);
  font-size: var(--fs-h2);
  line-height: 1;
}
.user-more[aria-expanded="true"] {
  border-color: var(--border);
  background: var(--surface2);
  color: var(--text);
}
.user-more-label { display: none; }
.user-row-menu-panel {
  position: fixed;
  z-index: 1000;
  width: min(212px, calc(100vw - 16px));
  max-height: calc(100dvh - 16px);
  overflow-y: auto;
  padding: 4px;
  border: 1px solid var(--border2);
  border-radius: var(--radius-md);
  background: var(--surface);
  box-shadow: var(--shadow-md);
}
.user-row-menu-panel .menu-action {
  display: block;
  width: 100%;
  min-height: 40px;
  padding: var(--space-2) var(--space-3);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text2);
  text-align: left;
}
.user-row-menu-panel .menu-action:hover:not(:disabled) {
  background: var(--surface2);
  color: var(--text);
}
.user-row-menu-panel .menu-action:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.user-row-menu-panel .menu-action.danger:hover:not(:disabled) {
  color: var(--red-h);
}

.settings-page {
  width: 100%;
}
.settings-groups {
  display: grid;
  gap: var(--space-4);
}
.settings-group {
  display: grid;
  grid-template-columns: minmax(190px, .55fr) minmax(0, 1fr);
  gap: clamp(var(--space-4), 5vw, var(--space-7));
  padding: clamp(var(--space-4), 3vw, var(--space-6));
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg1);
}
.settings-group-heading {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
}
.settings-group-heading h3 {
  margin: 0;
  color: var(--text);
  font-size: var(--fs-md);
}
.settings-fields {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-5) var(--space-4);
}
.setting-field {
  display: grid;
  align-content: start;
  gap: var(--space-2);
  margin: 0;
}
.setting-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  min-height: 22px;
  width: 100%;
}
.setting-label-group {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.setting-label-group > label,
.setting-label-group > span,
.setting-label-group > strong,
.setting-label-row > label {
  margin: 0;
  color: var(--text);
  font-size: var(--fs-sm);
  font-weight: 600;
}
.field-group .setting-label-group > label {
  font-weight: 500;
}
.settings-fields input:not([type="checkbox"]):not([type="range"]) {
  width: 100%;
  min-height: 40px;
  margin-top: 0;
  background-color: var(--bg2);
  color: var(--text);
  -webkit-text-fill-color: var(--text);
}
.turnstile-keys-fields {
  padding-top: var(--space-3);
  border-top: 1px solid var(--border);
}
.field-meta-note {
  color: var(--text3);
  font-size: var(--fs-xs);
  font-weight: 500;
}
.setting-slider-heading {
  display: flex;
  justify-content: space-between;
  gap: var(--space-4);
  align-items: center;
}
.setting-slider-heading > strong {
  color: var(--text);
  font-size: var(--fs-sm);
  font-weight: 600;
}
.file-limit-body {
  margin-top: var(--space-3);
}
.file-limit-controls {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-3);
}
.file-limit-input-row {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}
.file-limit-input-row input[type="number"] {
  width: 104px !important;
  min-height: 36px !important;
  margin-top: 0 !important;
  font-variant-numeric: tabular-nums;
}
.unit-segment {
  display: inline-flex;
  padding: 2px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
}
.unit-segment button {
  min-width: 40px;
  min-height: 30px;
  padding: 0 var(--space-2);
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--text2);
  font-size: var(--fs-xs);
  font-weight: 600;
}
.unit-segment button.active {
  background: var(--surface2);
  color: var(--text);
}
.file-limit-unlimited-control {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--text2);
  font-size: var(--fs-xs);
  font-weight: 500;
}
.setting-slider input[type="range"] {
  width: 100%;
  margin-top: var(--space-3);
  accent-color: var(--accent);
}
.range-labels {
  display: flex;
  justify-content: space-between;
  color: var(--text3);
  font-size: var(--fs-xs);
}

.upload-access-control {
  display: grid;
  gap: var(--space-2);
}
.upload-access-control > div:first-child > small {
  display: block;
  margin-top: 4px;
  color: var(--text3);
  font-size: var(--fs-xs);
  font-weight: 400;
}
.upload-access-toggle {
  display: grid;
  width: fit-content;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--surface2) 62%, var(--bg));
}
.upload-access-toggle button {
  display: grid;
  justify-items: start;
  gap: 2px;
  min-height: 36px;
  padding: var(--space-2) var(--space-3);
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text2);
  text-align: left;
}
.upload-access-toggle button span {
  font-size: 11px;
  color: var(--text3);
}
.upload-access-toggle button:hover {
  color: var(--text);
  background: color-mix(in srgb, var(--surface2) 72%, transparent);
}
.upload-access-toggle button:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.upload-access-toggle button.selected {
  border-color: var(--border2);
  background: var(--surface2);
  color: var(--text);
}
.upload-access-toggle button.selected strong {
  color: var(--text);
}

.setting-toggle-row,
.webhook-enable-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
  padding: var(--space-3) 0;
  border-top: 1px solid var(--border);
  background: transparent;
}
.setting-toggle-copy {
  min-width: 0;
  display: grid;
  gap: 2px;
}
.setting-toggle-copy strong {
  color: var(--text);
  font-size: var(--fs-sm);
  font-weight: 600;
}
.setting-toggle-copy small {
  color: var(--text3);
  font-size: var(--fs-xs);
  line-height: 1.45;
}
.setting-toggle-control {
  display: inline-flex;
  align-items: center;
  gap: var(--space-3);
  flex: none;
}

.toggle-switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 40px;
  min-width: 40px;
  height: 22px;
  min-height: 22px;
  padding: 2px;
  box-sizing: border-box;
  border: 1px solid var(--input-border);
  border-radius: var(--radius-full);
  background: var(--bg3);
  transition: background var(--duration-fast) var(--ease-out), border-color var(--duration-fast) var(--ease-out);
}
.toggle-switch[aria-checked="true"] {
  border-color: var(--accent);
  background: var(--accent);
}
.toggle-switch-thumb {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.28);
  transition: transform var(--duration-fast) var(--ease-out);
}
.toggle-switch[aria-checked="true"] .toggle-switch-thumb {
  transform: translateX(18px);
  background: #ffffff;
}
.toggle-switch:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.settings-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
  margin-top: var(--space-4);
  padding-top: var(--space-2);
}
.settings-footer-status {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.settings-footer p {
  margin: 0;
  color: var(--text3);
  font-size: var(--fs-xs);
}
.settings-footer-actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.settings-footer .btn-primary {
  min-width: 140px;
}

.branding-field {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
  padding: var(--space-3) 0 0;
  border-top: 1px solid var(--border);
}
.branding-field-copy {
  display: flex;
  align-items: center;
}
.branding-field-copy .setting-label-group > span {
  color: var(--text);
  font-size: var(--fs-sm);
  font-weight: 600;
}
.branding-accent-btn,
.branding-logo-btn {
  appearance: none;
  -webkit-appearance: none;
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  padding: 6px var(--space-3);
  border: 1px solid var(--border2);
  border-radius: var(--radius-md);
  background-color: var(--bg2);
  color: var(--text);
  -webkit-text-fill-color: var(--text);
}
.branding-accent-btn:hover,
.branding-logo-btn:hover {
  border-color: var(--accent);
}
.accent-swatch {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  border: 1px solid var(--border2);
}
.branding-accent-btn code {
  color: var(--text2);
  font-size: var(--fs-xs);
}
.branding-change {
  color: var(--accent);
  font-size: var(--fs-xs);
  font-weight: 600;
}
.logo-swatch {
  width: 30px;
  height: 30px;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg2);
}
.logo-swatch svg {
  width: 20px;
  height: 20px;
  display: block;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8px;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.logo-swatch img {
  max-width: 80%;
  max-height: 80%;
  object-fit: contain;
}
.logo-swatch-label {
  color: var(--text2);
  font-size: var(--fs-xs);
  font-weight: 500;
  text-transform: capitalize;
}

.webhook-events-fieldset {
  border: 0;
  margin: 0;
  padding: 0;
  display: grid;
  gap: var(--space-2);
}
.webhook-events-fieldset legend {
  padding: 0;
  color: var(--text);
  font-size: var(--fs-sm);
  font-weight: 500;
}
.webhook-events {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-2);
}
.event-option {
  display: flex;
  gap: var(--space-2);
  align-items: flex-start;
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  cursor: pointer;
}
.event-option strong {
  font-weight: 500;
}
.webhook-section-heading {
  margin-bottom: var(--space-4);
}
.webhooks-heading-meta {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.orphaned-failures-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin-bottom: var(--space-3);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg2);
}
.webhook-endpoint-list {
  display: grid;
  gap: var(--space-3);
}
.webhook-endpoint {
  display: grid;
  gap: var(--space-3);
  padding: var(--space-4);
  border-radius: var(--radius-md);
}
.webhook-endpoint.is-enabled {
  background: var(--bg1);
  border: 1px solid var(--border2);
}
.webhook-endpoint.is-disabled {
  background: var(--bg);
  border: 1px dashed var(--border2);
}
.webhook-endpoint-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
}
.webhook-endpoint-main {
  min-width: 0;
  display: grid;
  gap: var(--space-2);
}
.webhook-event-list,
.webhook-endpoint-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.webhook-endpoint-topline {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 12px;
}
.webhook-failure-summary {
  display: inline-flex;
  align-items: center;
  font-size: var(--fs-xs);
  font-weight: 600;
  white-space: nowrap;
}
.webhook-failure-summary.is-failing {
  color: var(--red);
}
.webhook-failure-summary.is-resolved {
  color: var(--amber);
}
.webhook-signing,
.webhook-last-delivery {
  display: inline-flex;
  align-items: center;
  font-size: var(--fs-xs);
  white-space: nowrap;
}
.webhook-signing {
  color: var(--text2);
}
.webhook-signing.is-signed { color: var(--accent); }
.webhook-signing.is-unsigned { color: var(--text3); }
.webhook-last-delivery {
  color: var(--text2);
}
.webhook-last-delivery.tone-delivered { color: var(--text); font-weight: 500; }
.webhook-last-delivery.tone-failed { color: var(--red); }
.webhook-last-delivery.tone-pending { color: var(--amber); }
.webhook-last-delivery.tone-empty { color: var(--text3); }

.webhook-event-chip {
  display: inline-flex;
  align-items: center;
  min-height: 22px;
  padding: 2px 7px;
  border-radius: var(--radius-xs);
  font-size: var(--fs-xs);
  white-space: nowrap;
  color: var(--text2);
  border: 1px solid var(--border);
  background: var(--bg2);
}
.webhook-endpoint.is-disabled .webhook-event-chip {
  border-style: dashed;
  color: var(--text3);
}
.webhook-url {
  display: block;
  max-width: min(640px, 60vw);
  overflow: hidden;
  color: var(--text);
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.webhook-endpoint.is-disabled .webhook-url {
  color: var(--text2);
}
.webhook-endpoint-meta {
  flex: none;
  display: grid;
  justify-items: end;
  gap: var(--space-2);
}
.webhook-modal {
  display: grid;
  gap: var(--space-4);
}
.webhook-modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}
.webhook-modal-header h2 {
  margin: 0;
  color: var(--text);
  font-size: var(--fs-h2);
  font-weight: 600;
}
.webhook-modal-form {
  gap: var(--space-4);
}
.webhook-modal-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-2);
  padding-top: var(--space-1);
}
.delivery-endpoint {
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  color: var(--text2);
}

.span-2 {
  grid-column: 1 / -1;
}
.inline-check {
  display: flex !important;
  align-items: center;
  gap: var(--space-2);
}

.upload-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-3);
  margin-bottom: var(--space-3);
}
.upload-toolbar-main {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
  min-width: 0;
}
.upload-search {
  position: relative;
  flex: 1 1 220px;
  min-width: 180px;
  display: flex;
  align-items: center;
}
.upload-toolbar .upload-toolbar-main label.upload-search input[aria-label],
.audit-heading .audit-filters label.upload-search input[aria-label],
.upload-search input {
  width: 100%;
  min-height: 44px;
  padding-right: 34px;
}
.upload-search-placeholder {
  position: absolute;
  left: 12px;
  color: var(--text3);
  font-size: var(--fs-sm);
  pointer-events: none;
}
.upload-search-placeholder strong {
  color: var(--text2);
  font-weight: 600;
}
.upload-search input:focus + .upload-search-placeholder {
  opacity: 0.4;
}
.upload-search svg,
.upload-search .search-clear {
  position: absolute;
  right: 10px;
  color: var(--text3);
}
.upload-search .search-clear {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  font-size: 16px;
}
.upload-search .search-clear:hover {
  color: var(--text);
}
.search-spinner {
  animation: spin 0.9s linear infinite;
}
@keyframes spin {
  to { transform: rotate(360deg); }
}

.upload-list-toolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-3);
  margin-bottom: var(--space-3);
  padding-bottom: var(--space-2);
  border-bottom: 1px solid var(--border);
}
.upload-latest {
  margin-left: auto;
  color: var(--text2);
  font-size: var(--fs-xs);
}
.upload-selection-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.upload-selection-bar .selection-count {
  color: var(--text2);
  font-size: var(--fs-xs);
}
.select-all-pages,
.all-pages-selected {
  color: var(--accent-h);
  font-size: var(--fs-xs);
}
.select-all-pages {
  padding: var(--space-1) var(--space-2);
  border: 1px solid color-mix(in srgb, var(--accent) 42%, var(--border));
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--accent) 8%, transparent);
}
.select-all-pages:hover:not(:disabled) {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 14%, transparent);
}
.clear-selection {
  padding: var(--space-1) var(--space-2);
  border: 0;
  background: transparent;
  color: var(--text3);
  font-size: var(--fs-xs);
}
.clear-selection:hover:not(:disabled) {
  color: var(--text);
}

.admin-table {
  width: 100%;
  border-collapse: separate;
  border-spacing: 0;
}
.admin-table tbody tr {
  transition: background var(--duration-fast) var(--ease-out);
}
.admin-table tbody tr:hover td {
  background: color-mix(in srgb, var(--surface2) 48%, transparent);
}
.admin-table tbody tr:has(input[type="checkbox"]:checked) td {
  background: color-mix(in srgb, var(--accent) 10%, transparent);
}
.card {
  padding: var(--space-4);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--surface);
}
.card > h2 {
  margin: 0 0 var(--space-3);
  font-size: var(--fs-h2);
}
.card-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  flex-wrap: wrap;
  margin-bottom: var(--space-3);
}
.card-heading h2 {
  margin: 0;
  font-size: var(--fs-h2);
}
.table-scroll {
  overflow-x: auto;
  max-width: 100%;
}
.upload-table-toolbar {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.upload-table-toolbar .page-size-wrap {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}
.upload-table-toolbar .page-size-label {
  color: var(--text3);
  font-size: var(--fs-xs);
}
.page-size-segment {
  display: inline-flex;
  padding: 2px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
}
.page-size-btn {
  min-width: 34px;
  min-height: 28px;
  padding: 2px 8px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--text2);
  font-size: var(--fs-xs);
}
.page-size-btn.active {
  background: var(--surface2);
  color: var(--text);
  font-weight: 600;
}
.admin-actions-menu {
  position: relative;
}
.upload-actions-trigger {
  min-height: 34px;
}
.admin-actions-menu-panel {
  position: absolute;
  right: 0;
  top: calc(100% + 6px);
  z-index: 20;
  min-width: 180px;
  padding: 4px;
  border: 1px solid var(--border2);
  border-radius: var(--radius-md);
  background: var(--surface);
  box-shadow: var(--shadow-md);
}
.admin-actions-menu-panel .menu-action {
  display: block;
  width: 100%;
  padding: var(--space-2) var(--space-3);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text2);
  text-align: left;
}
.admin-actions-menu-panel .menu-action:hover:not(:disabled) {
  background: var(--surface2);
  color: var(--text);
}
.admin-actions-menu-panel .menu-action.danger:hover:not(:disabled) {
  color: var(--red-h);
}
.admin-actions-menu-panel .menu-action:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.error-box {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  margin-bottom: var(--space-3);
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--error-border);
  border-radius: var(--radius-md);
  background: var(--danger-bg);
  color: var(--red-h);
}
.danger-card {
  border-color: var(--error-border);
  background: color-mix(in srgb, var(--danger-bg) 50%, var(--surface));
}
.danger-card p + p {
  margin-top: var(--space-1);
}

.admin-layout .selection-disabled {
  opacity: 0.45;
}
.empty-state {
  margin: var(--space-4) 0;
  color: var(--text3);
  text-align: center;
}
.upload-empty-state {
  display: grid;
  justify-items: center;
  gap: var(--space-2);
  padding: var(--space-6) var(--space-4);
  text-align: center;
}
.upload-empty-state strong {
  color: var(--text);
  font-size: var(--fs-md);
}
.upload-empty-state p {
  margin: 0;
  color: var(--text2);
  font-size: var(--fs-sm);
}
.pagination-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  flex-wrap: wrap;
  margin-top: var(--space-3);
  padding-top: var(--space-3);
  border-top: 1px solid var(--border);
  color: var(--text2);
  font-size: var(--fs-xs);
}
.pagination-bar > div {
  display: flex;
  gap: var(--space-2);
}
.pagination-bar button:disabled {
  opacity: 0.4;
}

.token-dialog {
  display: grid;
  gap: var(--space-3);
}
.token-dialog-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-3);
}
.token-dialog-header h2 {
  margin: 4px 0 0;
  font-size: var(--fs-h2);
}
.eyebrow {
  margin: 0;
  color: var(--text3);
  font-size: var(--fs-xs);
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
}
.token-value {
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  word-break: break-all;
}
.token-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
}
.token-expiry {
  margin: 0;
}

.admin-table td,
.admin-table th {
  vertical-align: middle;
}
.upload-name-cell {
  min-width: 180px;
  white-space: nowrap;
}
.upload-file-icon,
.upload-name-link {
  display: inline-flex;
  align-items: center;
  vertical-align: middle;
  min-width: 0;
}
.upload-file-icon {
  margin-right: var(--space-2);
  color: var(--text3);
}
.upload-name-link {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--text);
  font-weight: 500;
  text-align: left;
  max-width: 280px;
}
.upload-name-link:hover .upload-filename-base { color: var(--accent); }
.upload-filename-base {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.upload-filename-ext {
  flex: none;
  color: var(--text3);
}
.upload-owner-cell {
  white-space: nowrap;
}
.upload-owner-cell > * {
  vertical-align: middle;
}
.upload-owner-cell > span + * {
  margin-left: var(--space-2);
}
.upload-hover-preview {
  position: fixed;
  z-index: 300;
  width: 264px;
  max-width: calc(100vw - 24px);
  padding: 7px;
  border: 1px solid var(--border2);
  border-radius: var(--radius-md);
  background: var(--bg1);
  box-shadow: var(--shadow-lg);
  pointer-events: none;
}
.hover-stage {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 248px;
  height: 148px;
  overflow: hidden;
  border-radius: var(--radius-sm);
  background: var(--bg);
}
.hover-single-media {
  display: block;
  width: 100%;
  height: 100%;
  max-width: 100%;
  max-height: 148px;
  object-fit: contain;
}
.hover-storyboard-viewport {
  position: relative;
  overflow: hidden;
  border-radius: calc(var(--radius-sm) - 2px);
  background: var(--bg);
}
.hover-storyboard-sprite {
  display: block;
  height: 100%;
  max-width: none;
  object-fit: fill;
  will-change: transform;
}
.hover-progress-overlay {
  position: absolute;
  right: 6px;
  bottom: 6px;
  left: 6px;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;
  pointer-events: none;
}
.hover-time-badge {
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  background: rgba(15, 13, 12, 0.78);
  color: #f5f2ed;
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1.35;
}
.hover-progress-track {
  display: flex;
  width: 100%;
  gap: 3px;
}
.hover-progress-segment {
  flex: 1 1 0;
  height: 3px;
  border-radius: var(--radius-full);
  background: rgba(255, 255, 255, 0.28);
  transition: background 120ms var(--ease-out);
}
.hover-progress-segment.passed {
  background: rgba(255, 255, 255, 0.65);
}
.hover-progress-segment.active {
  background: var(--accent);
}
.hover-loading {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  width: 100%;
  height: 100%;
  color: var(--text2);
  font-size: var(--fs-xs);
}
.loading-spinner {
  width: 12px;
  height: 12px;
  border-radius: var(--radius-full);
  border: 2px solid var(--border2);
  border-top-color: var(--text2);
  animation: spin 0.8s linear infinite;
}
.hover-storyboard-shimmer {
  position: absolute;
  right: 0;
  bottom: 0;
  left: 0;
  height: 2px;
  background: linear-gradient(90deg, transparent, var(--accent), transparent);
  background-size: 60% 100%;
  background-repeat: no-repeat;
  animation: hover-shimmer-slide 1.1s var(--ease-out) infinite;
  pointer-events: none;
}
@keyframes hover-shimmer-slide {
  from { background-position: -60% 0; }
  to { background-position: 160% 0; }
}
.hover-footer {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
  margin-top: 7px;
  padding: 0 2px 1px;
}
.hover-name {
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
  color: var(--text);
  font-size: var(--fs-xs);
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.hover-meta {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--text3);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
@media (hover: none) and (any-hover: none) {
  .upload-hover-preview {
    display: none;
  }
}
.upload-row-actions {
  min-width: 260px;
  text-align: right;
  white-space: nowrap;
}
.upload-action,
.upload-more {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 82px;
  min-height: 34px;
  margin-left: var(--space-2);
  border-radius: var(--radius-sm);
  text-decoration: none;
}
.upload-row-actions > .upload-action:first-child {
  min-width: 120px;
  padding-inline: var(--space-3);
}
.upload-row-menu {
  position: relative;
  display: inline-block;
}
.upload-more {
  min-width: 36px;
  padding-inline: var(--space-2);
  font-size: var(--fs-h2);
  line-height: 1;
}
.upload-more[aria-expanded="true"] {
  border-color: var(--border);
  background: var(--surface2);
  color: var(--text);
}
.upload-row-menu-panel {
  position: fixed;
  z-index: 1000;
  width: min(176px, calc(100vw - 16px));
  padding: 4px;
  border: 1px solid var(--border2);
  border-radius: var(--radius-md);
  background: var(--surface);
  box-shadow: var(--shadow-md);
  text-align: left;
}
.upload-row-menu-panel .menu-action {
  display: block;
  width: 100%;
  min-height: 38px;
  padding: var(--space-2) var(--space-3);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text2);
  text-align: left;
  text-decoration: none;
}
.upload-row-menu-panel .menu-action:hover:not(:disabled) {
  background: var(--surface2);
  color: var(--text);
}
.upload-row-menu-panel .menu-action.danger:hover:not(:disabled) {
  color: var(--red-h);
}

.audit-heading {
  align-items: center;
}
.audit-filters {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.audit-search {
  min-width: 220px;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

@media (max-width: 760px) {
  .create-token-fields {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .create-token-submit {
    grid-column: 1 / -1;
    justify-self: start;
  }
  .admin-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .tabs button { padding: var(--space-2) var(--space-4); }
  .webhook-endpoint-row {
    align-items: stretch;
    flex-direction: column;
  }
  .webhook-url {
    max-width: 100%;
  }
  .webhook-endpoint-meta {
    justify-items: stretch;
  }
  .webhook-endpoint-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .webhook-endpoint-actions button {
    width: 100%;
  }
  .registration-token-row {
    grid-template-columns: auto minmax(0, 1fr);
  }
  .registration-token-heading-actions {
    width: 100%;
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
  }
  .registration-token-badge {
    grid-column: 2;
    justify-self: start;
  }
  .registration-token-row > button {
    grid-column: 1 / -1;
    width: 100%;
  }
}

@media (max-width: 700px) {
  .settings-group {
    grid-template-columns: 1fr;
    gap: var(--space-4);
  }
  .settings-footer {
    align-items: stretch;
    flex-direction: column;
  }
  .settings-footer-actions {
    width: 100%;
    justify-content: flex-end;
  }
  .settings-footer .btn-primary {
    flex: 1;
  }
}

@media (min-width: 701px) {
  .settings-group-branding .settings-fields {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 600px) {
  .create-user-fields,
  .create-token-fields,
  .webhook-events,
  .settings-fields {
    grid-template-columns: 1fr;
  }
  .form-submit-btn,
  .create-token-submit {
    justify-self: stretch;
    width: 100%;
  }
  .create-user-footer {
    flex-direction: column;
    align-items: stretch;
  }
  .webhook-modal-actions {
    display: grid;
    grid-template-columns: 1fr 1fr;
  }
  .webhook-modal-actions button {
    width: 100%;
  }
  .setting-toggle-row,
  .webhook-enable-row {
    flex-direction: row;
    align-items: center;
  }
  .branding-field {
    flex-direction: column;
    align-items: stretch;
  }
  .upload-access-toggle {
    width: 100%;
  }
  .setting-toggle-control {
    justify-content: flex-end;
  }
  .branding-accent-btn,
  .branding-logo-btn {
    width: 100%;
    justify-content: space-between;
  }
  .admin-tabs-row {
    display: grid;
    grid-template-columns: 32px minmax(0, 1fr) 32px;
    align-items: center;
    gap: 8px;
  }
  .admin-tabs {
    grid-column: 2;
    width: 100%;
    scroll-padding-inline: 12px;
    scroll-snap-type: x proximity;
    touch-action: pan-x;
    -webkit-overflow-scrolling: touch;
  }
  .admin-tabs-scroll-button--left { grid-column: 1; }
  .admin-tabs-scroll-button--right { grid-column: 3; }
  .admin-tabs button { scroll-snap-align: center; }
  .admin-tabs button.active::after {
    top: 0;
    bottom: auto;
  }

  .admin-table tbody tr:hover:not(:has(input[type="checkbox"]:checked)) td,
  .uploads-table tbody tr:has(input[type="checkbox"]:checked) td {
    background: transparent;
  }
  .uploads-table tbody tr:has(input[type="checkbox"]:checked) {
    border-color: color-mix(in srgb, var(--accent) 34%, var(--border));
    background: color-mix(in srgb, var(--accent) 10%, var(--bg1));
  }
  .webhook-section-heading {
    align-items: flex-start;
  }
  .webhook-endpoint {
    padding: var(--space-3);
  }

  .uploads-table-scroll,
  .users-table-scroll,
  .webhook-deliveries-scroll {
    border: 0;
    border-radius: 0;
    background: transparent;
    overflow-x: visible;
    overflow-y: visible;
    box-shadow: none;
  }
  .upload-toolbar,
  .upload-toolbar-main,
  .upload-list-toolbar {
    align-items: stretch;
  }
  .upload-search,
  .upload-search input,
  .audit-filters,
  .audit-search {
    width: 100%;
  }
  .upload-table-toolbar {
    justify-content: space-between;
    width: 100%;
  }
  .upload-latest {
    order: 3;
    width: 100%;
    margin-left: 0;
  }
  .upload-table-toolbar .page-size-label {
    display: none;
  }
  .admin-actions-menu-panel {
    right: 0;
  }

  .uploads-table,
  .users-table,
  .webhook-deliveries-table {
    min-width: 0;
  }
  .uploads-table thead,
  .users-table thead,
  .webhook-deliveries-table thead {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  .uploads-table,
  .uploads-table tbody,
  .uploads-table tr,
  .uploads-table td,
  .users-table,
  .users-table tbody,
  .users-table tr,
  .users-table td,
  .webhook-deliveries-table,
  .webhook-deliveries-table tbody,
  .webhook-deliveries-table tr,
  .webhook-deliveries-table td {
    display: block;
    width: 100%;
  }
  .uploads-table tbody,
  .users-table tbody,
  .webhook-deliveries-table tbody {
    display: grid;
    gap: var(--space-2);
  }

  .webhook-deliveries-table tbody tr {
    display: grid;
    gap: var(--space-2);
    padding: var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: color-mix(in srgb, var(--surface) 92%, transparent);
  }
  .webhook-deliveries-table td {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    min-width: 0;
    padding: 0;
    border: 0;
    font-size: var(--fs-xs);
    color: var(--text2);
  }
  .webhook-deliveries-table td::before {
    content: attr(data-label);
    color: var(--text3);
    flex: none;
  }

  .uploads-table tbody tr {
    display: grid;
    grid-template-columns: 24px minmax(0, 1fr);
    gap: var(--space-2) var(--space-3);
    padding: var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
  }
  .uploads-table td {
    min-width: 0;
    padding: 0;
    border: 0;
  }
  .uploads-table .select-col {
    grid-column: 1;
    grid-row: 1 / span 6;
  }
  .uploads-table .upload-name-cell,
  .uploads-table td[data-label] {
    grid-column: 2;
  }
  .uploads-table .upload-name-cell {
    display: flex;
    align-items: center;
    text-align: left;
    min-width: 0;
    white-space: normal;
  }
  .uploads-table .upload-name-link {
    width: auto;
    max-width: calc(100% - 36px);
    min-width: 0;
    align-items: center;
  }
  .uploads-table .upload-filename-base {
    flex: 0 1 auto;
    max-width: none;
  }
  .uploads-table td[data-label] {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    color: var(--text2);
    font-size: var(--fs-xs);
  }
  .uploads-table td[data-label]::before {
    content: attr(data-label);
    flex: 0 0 52px;
    color: var(--text3);
  }
  .uploads-table .upload-owner-cell > span:first-child {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .uploads-table .upload-row-actions {
    grid-column: 1 / -1;
    grid-row: auto;
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: var(--space-2);
    align-items: stretch;
    width: auto;
    min-width: 0;
    padding: 0;
    margin-top: var(--space-1);
  }
  .admin-layout .uploads-table .upload-row-actions .upload-action,
  .admin-layout .uploads-table .upload-row-actions .upload-more {
    width: 100%;
    min-width: 0;
    min-height: 40px;
    margin: 0;
    padding: 0 var(--space-2) !important;
  }
  .uploads-table .upload-action span { display: inline; }

  .users-table tbody tr {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--space-3);
    padding: var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--bg1);
  }
  .users-table td {
    min-width: 0;
    padding: 0;
    border: 0;
  }
  .users-table .user-name-cell,
  .users-table .user-actions-cell {
    grid-column: 1 / -1;
  }
  .users-table td[data-label]:not(.user-name-cell):not(.user-actions-cell) {
    display: grid;
    justify-items: start;
    gap: 2px;
    color: var(--text2);
    font-size: var(--fs-sm);
    overflow-wrap: anywhere;
  }
  .users-table td[data-label]:not(.user-name-cell):not(.user-actions-cell)::before {
    content: attr(data-label);
    color: var(--text3);
    font-size: var(--fs-xs);
  }
  .users-table .user-name-cell > .user-name-row {
    color: var(--text);
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .users-table td.user-actions-cell {
    display: block;
    width: 100%;
    text-align: left;
    margin-top: var(--space-1);
    padding-top: var(--space-3);
    padding-right: 0;
    border-top: 1px solid var(--border);
  }
  .users-table .user-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    width: 100%;
    min-width: 0;
    gap: var(--space-2);
  }
  .users-table .user-more,
  .users-table .user-actions > .btn-danger {
    width: 100%;
    min-width: 0;
    height: 40px;
    min-height: 40px;
    padding: 0 var(--space-2);
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .users-table .user-more { font-size: var(--fs-sm); }
  .users-table .user-more-icon { display: none; }
  .users-table .user-more-label { display: inline; }

  .audit-table-scroll {
    display: block;
    box-sizing: border-box;
    min-width: 0;
    width: 100%;
    max-width: 100%;
    overflow-x: scroll;
    overflow-y: hidden;
    touch-action: pan-x;
    overscroll-behavior-x: contain;
    -webkit-overflow-scrolling: touch;
  }
  .audit-table {
    min-width: max(100%, 720px);
    width: max-content;
  }
}

@media (max-width: 480px) {
  .admin-grid { grid-template-columns: minmax(0, 1fr); }
}
</style>
