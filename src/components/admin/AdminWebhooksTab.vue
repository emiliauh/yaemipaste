<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  adminCreateWebhook,
  adminDeleteWebhook,
  adminDismissWebhookFailures,
  adminTestWebhook,
  adminUpdateWebhook,
  type AdminDashboard,
  type AdminWebhook,
  type WebhookDelivery,
} from '../../lib/api'
import type { AdminScope } from '../../lib/adminData'
import BaseModal from '../BaseModal.vue'
import InfoTip from '../InfoTip.vue'
import StatusBadge, { type StatusVariant } from '../StatusBadge.vue'
import {
  ADMIN_PAGE_SIZE,
  clampPage,
  DEFAULT_WEBHOOK_EVENTS,
  formatPageLabel,
  pageCount,
  ts,
  WEBHOOK_EVENT_OPTIONS,
  webhookEventLabel,
  type ConfirmationRequest,
} from './admin-utils'

const props = defineProps<{
  webhooks: AdminWebhook[]
  deliveries: WebhookDelivery[]
  dashboard: AdminDashboard | null
  loading: boolean
  actionBusy: boolean
  dismissingAll: boolean
}>()

const emit = defineEmits<{
  'run-action': [payload: { work: () => Promise<unknown>; success: string; scopes: AdminScope[] }]
  'request-confirmation': [request: ConfirmationRequest]
  'dismiss-resolved': []
  'test-webhook': [payload: { hookId: number; run: () => Promise<{ detail?: string; delivered?: boolean }> }]
  'modal-open-change': [open: boolean]
}>()

const webhooksPage = ref(1)
const deliveriesPage = ref(1)
const testingWebhookId = ref<number | null>(null)
const dismissingWebhookId = ref<number | null>(null)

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

const enabledWebhookCount = computed(() => (Array.isArray(props.webhooks) ? props.webhooks : []).filter((hook) => hook.enabled).length)
const webhooksTotalPages = computed(() => pageCount(props.webhooks.length, ADMIN_PAGE_SIZE))
const safeWebhooksPage = computed(() => clampPage(webhooksPage.value, props.webhooks.length, ADMIN_PAGE_SIZE))
const pagedWebhooks = computed(() => props.webhooks.slice((safeWebhooksPage.value - 1) * ADMIN_PAGE_SIZE, safeWebhooksPage.value * ADMIN_PAGE_SIZE))

const deliveriesTotalPages = computed(() => pageCount(props.deliveries.length, ADMIN_PAGE_SIZE))
const safeDeliveriesPage = computed(() => clampPage(deliveriesPage.value, props.deliveries.length, ADMIN_PAGE_SIZE))
const pagedDeliveries = computed(() => props.deliveries.slice((safeDeliveriesPage.value - 1) * ADMIN_PAGE_SIZE, safeDeliveriesPage.value * ADMIN_PAGE_SIZE))

function webhookHealthFromDeliveries(webhookId: number) {
  const rows = props.deliveries.filter((item) => item.webhook_id === webhookId)
  const latestCompleted = rows.find((item) => item.status === 'delivered' || item.status === 'failed')
  const undismissedCount = rows.filter((item) => item.status === 'failed' && !item.dismissed_at).length
  const hook = props.webhooks.find((item) => item.id === webhookId)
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

const orphanedUndismissedFailureCount = computed(() => {
  const fromDeliveries = props.deliveries.filter(
    (item) => item.webhook_id == null && item.status === 'failed' && !item.dismissed_at,
  ).length
  if (fromDeliveries > 0) return fromDeliveries
  return props.dashboard?.webhook_failure_summary?.has_orphaned_failures ? 1 : 0
})

const webhooksTabDismissibleCount = computed(() => {
  const fromHooks = props.webhooks.reduce(
    (sum, hook) => sum + (webhookFailuresDismissible(hook) ? webhookUndismissedFailureCount(hook) : 0),
    0,
  )
  return fromHooks + orphanedUndismissedFailureCount.value
})

function lastDeliveryForWebhook(webhookId: number): WebhookDelivery | null {
  return props.deliveries.find((delivery) => delivery.webhook_id === webhookId) ?? null
}

function lastDeliverySummary(webhookId: number): { text: string; tone: 'delivered' | 'failed' | 'pending' | 'empty'; title?: string } {
  const hook = props.webhooks.find((item) => item.id === webhookId)
  const last = lastDeliveryForWebhook(webhookId)
  const status = last?.status ?? hook?.last_delivery_status ?? null
  if (!status) return { text: 'No deliveries yet', tone: 'empty' }
  const timestamp = last ? (last.delivered_at ?? last.created_at) : hook?.last_delivery_at
  const statusCode = last ? last.status_code : hook?.last_delivery_status_code
  const err = last ? last.error : hook?.last_delivery_error
  if (status === 'delivered') {
    return { text: `Last: Delivered (${statusCode ?? 200})`, tone: 'delivered', title: ts(timestamp) }
  }
  if (status === 'failed') {
    return { text: `Last: Failed (${statusCode ?? 'error'})`, tone: 'failed', title: err || ts(timestamp) }
  }
  return { text: 'Last: Pending', tone: 'pending', title: ts(timestamp) }
}

function webhookEndpointLabel(webhookId: number | null): { label: string; title?: string } {
  if (webhookId == null) return { label: '-' }
  const hook = props.webhooks.find((item) => item.id === webhookId)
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

function runWebhookTest(hook: AdminWebhook) {
  if (props.actionBusy) return
  testingWebhookId.value = hook.id
  emit('test-webhook', {
    hookId: hook.id,
    run: async () => {
      try {
        return await adminTestWebhook(hook.id)
      } finally {
        testingWebhookId.value = null
      }
    },
  })
}

function dismissWebhookFailures(webhookId: number) {
  if (props.actionBusy) return
  dismissingWebhookId.value = webhookId
  emit('run-action', {
    work: async () => {
      try {
        await adminDismissWebhookFailures(webhookId)
      } finally {
        dismissingWebhookId.value = null
      }
    },
    success: 'Webhook failures dismissed',
    scopes: ['webhooks', 'overview', 'audit'],
  })
}

function toggleWebhookEnabled(hook: AdminWebhook, enabled: boolean) {
  emit('run-action', {
    work: () => adminUpdateWebhook(hook.id, { enabled }),
    success: 'Webhook updated',
    scopes: ['webhooks', 'overview', 'audit'],
  })
}

function deleteWebhookWithConfirmation(hook: AdminWebhook) {
  emit('request-confirmation', {
    title: 'Delete webhook?',
    message: 'This endpoint and its delivery history will no longer be managed here.',
    detail: hook.url,
    confirmLabel: 'Delete webhook',
    success: 'Webhook deleted',
    scopes: ['webhooks', 'overview', 'audit'],
    work: async () => {
      await adminDeleteWebhook(hook.id)
      if (editingWebhookId.value === hook.id) closeWebhookModal()
    },
  })
}

function toggleWebhookModalEvent(eventValue: string, checked: boolean) {
  const current = new Set(webhookModalForm.value.events)
  if (checked) current.add(eventValue)
  else current.delete(eventValue)
  webhookModalForm.value.events = Array.from(current)
}

function openCreateWebhookModal() {
  const initial = { url: '', events: DEFAULT_WEBHOOK_EVENTS.split(','), secret: '', enabled: true }
  editingWebhookId.value = null
  webhookModalForm.value = { ...initial, events: [...initial.events] }
  webhookModalInitial.value = { ...initial, events: [...initial.events] }
  webhookModalMode.value = 'create'
}

function startEditWebhook(hook: AdminWebhook) {
  const initial = { url: hook.url, events: [...hook.events], secret: '', enabled: hook.enabled }
  editingWebhookId.value = hook.id
  webhookModalForm.value = { ...initial, events: [...initial.events] }
  webhookModalInitial.value = { ...initial, events: [...initial.events] }
  webhookModalMode.value = 'edit'
}

function closeWebhookModal() {
  if (props.actionBusy) return
  webhookModalMode.value = null
  editingWebhookId.value = null
}

function submitWebhookModal() {
  const url = webhookModalForm.value.url.trim()
  const events = [...webhookModalForm.value.events]
  const secret = webhookModalForm.value.secret.trim() || undefined
  const enabled = webhookModalForm.value.enabled
  if (!url || !events.length || props.actionBusy) return
  if (webhookModalMode.value === 'edit' && editingWebhookId.value !== null) {
    const id = editingWebhookId.value
    emit('run-action', {
      work: async () => {
        await adminUpdateWebhook(id, { url, events, secret, enabled })
        webhookModalMode.value = null
        editingWebhookId.value = null
      },
      success: 'Webhook updated',
      scopes: ['webhooks', 'overview', 'audit'],
    })
    return
  }
  emit('run-action', {
    work: async () => {
      await adminCreateWebhook({ url, events, secret, enabled })
      webhookModalMode.value = null
      editingWebhookId.value = null
    },
    success: 'Webhook created',
    scopes: ['webhooks', 'overview', 'audit'],
  })
}

watch(webhookModalOpen, (open) => {
  emit('modal-open-change', open)
})
</script>

<template>
  <section class="stack">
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
            @click="emit('dismiss-resolved')"
          >
            {{ dismissingAll ? 'Dismissing…' : 'Dismiss resolved' }}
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
        <button class="btn-ghost btn-xs" type="button" :disabled="actionBusy" @click="emit('dismiss-resolved')">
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
                <StatusBadge :variant="hook.enabled ? 'enabled' : 'disabled'" :label="hook.enabled ? 'Enabled' : 'Disabled'" />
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
                <button v-if="hook.enabled" class="btn-secondary btn-sm" type="button" :disabled="actionBusy" @click="runWebhookTest(hook)">
                  {{ testingWebhookId === hook.id ? 'Testing…' : 'Test' }}
                </button>
                <button v-else class="btn-secondary btn-sm" type="button" disabled title="Enable this endpoint to send a test delivery">
                  Test
                </button>

                <button
                  v-if="webhookUndismissedFailureCount(hook) > 0"
                  class="btn-ghost btn-sm"
                  type="button"
                  data-testid="webhook-dismiss-failures"
                  :disabled="actionBusy || !webhookFailuresDismissible(hook)"
                  :title="webhookFailuresDismissible(hook) ? 'Dismiss historical failures' : 'Run a passing test before dismissing'"
                  @click="dismissWebhookFailures(hook.id)"
                >
                  {{ dismissingWebhookId === hook.id ? 'Dismissing…' : 'Dismiss failures' }}
                </button>

                <button class="btn-ghost btn-sm" type="button" :disabled="actionBusy" @click="startEditWebhook(hook)">Edit</button>
                <button v-if="hook.enabled" class="btn-ghost btn-sm" type="button" :disabled="actionBusy" @click="toggleWebhookEnabled(hook, false)">Disable</button>
                <button v-else class="btn-secondary btn-sm" type="button" :disabled="actionBusy" @click="toggleWebhookEnabled(hook, true)">Enable</button>
                <button class="btn-danger btn-sm" type="button" :disabled="actionBusy" @click="deleteWebhookWithConfirmation(hook)">Delete</button>
              </div>
            </div>
          </div>
        </article>
      </div>
      <p v-if="!pagedWebhooks.length && !loading" class="empty-state">No webhooks configured yet.</p>
      <div class="pagination-bar" aria-label="Webhook pagination">
        <span>{{ formatPageLabel(safeWebhooksPage, webhooks.length, ADMIN_PAGE_SIZE) }}</span>
        <div>
          <button class="btn-ghost" type="button" :disabled="safeWebhooksPage <= 1" @click="webhooksPage = clampPage(safeWebhooksPage - 1, webhooks.length, ADMIN_PAGE_SIZE)">Previous</button>
          <button class="btn-ghost" type="button" :disabled="safeWebhooksPage >= webhooksTotalPages" @click="webhooksPage = clampPage(safeWebhooksPage + 1, webhooks.length, ADMIN_PAGE_SIZE)">Next</button>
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
                <StatusBadge :variant="deliveryStatusVariant(delivery.status)" :label="deliveryStatusLabel(delivery.status)" />
              </td>
              <td data-label="Result">{{ deliveryResultText(delivery) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-if="!deliveries.length && !loading" class="empty-state">No webhook deliveries recorded yet.</p>
      <div class="pagination-bar" aria-label="Delivery pagination">
        <span>{{ formatPageLabel(safeDeliveriesPage, deliveries.length, ADMIN_PAGE_SIZE) }}</span>
        <div>
          <button class="btn-ghost" type="button" :disabled="safeDeliveriesPage <= 1" @click="deliveriesPage = clampPage(safeDeliveriesPage - 1, deliveries.length, ADMIN_PAGE_SIZE)">Previous</button>
          <button class="btn-ghost" type="button" :disabled="safeDeliveriesPage >= deliveriesTotalPages" @click="deliveriesPage = clampPage(safeDeliveriesPage + 1, deliveries.length, ADMIN_PAGE_SIZE)">Next</button>
        </div>
      </div>
    </div>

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
        <button class="btn-ghost icon-close" type="button" :disabled="actionBusy" aria-label="Close webhook dialog" @click="closeWebhookModal">✕</button>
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
            <label v-for="event in WEBHOOK_EVENT_OPTIONS" :key="event.value" class="event-option">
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
  </section>
</template>
