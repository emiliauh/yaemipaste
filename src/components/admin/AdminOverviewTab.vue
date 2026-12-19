<script setup lang="ts">
import { computed } from 'vue'
import { formatBytes, type AdminDashboard, type WebhookFailureSummary } from '../../lib/api'
import ShareXBadge from '../ShareXBadge.vue'
import StatusBadge from '../StatusBadge.vue'
import {
  auditStatusLabel,
  auditStatusVariant,
  isShareXUpload,
  ts,
  uploadDisplayName,
  uploadOwner,
  type AdminTab,
} from './admin-utils'

const props = defineProps<{
  dashboard: AdminDashboard | null
  loading: boolean
  actionBusy: boolean
  dismissingAll: boolean
}>()

const emit = defineEmits<{
  'select-tab': [tab: AdminTab]
  'dismiss-resolved': []
}>()

const webhookFailureSummary = computed<WebhookFailureSummary>(() => {
  const fromApi = props.dashboard?.webhook_failure_summary
  if (fromApi) return fromApi
  const raw = props.dashboard?.failed_webhook_deliveries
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
</script>

<template>
  <section v-if="loading && !dashboard" class="admin-grid" role="status" aria-label="Loading overview">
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

  <section v-else-if="dashboard" class="admin-grid">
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

    <div v-if="dashboard.warnings?.length" class="card wide danger-card" role="alert">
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
            @click="emit('dismiss-resolved')"
          >
            {{
              dismissingAll
                ? 'Dismissing…'
                : webhookFailureSummary.active_failing_count > 0 && webhookFailureSummary.dismissible_count > 0
                  ? 'Dismiss resolved'
                  : 'Dismiss'
            }}
          </button>
          <button class="btn-secondary btn-sm" type="button" @click="emit('select-tab', 'Webhooks')">Inspect webhooks</button>
        </div>
      </div>
      <div v-if="dashboard.suspended_user_count > 0" class="card alert-banner is-warning">
        <div>
          <strong>{{ dashboard.suspended_user_count }} suspended {{ dashboard.suspended_user_count === 1 ? 'account' : 'accounts' }}</strong>
        </div>
        <button class="btn-secondary btn-sm" type="button" @click="emit('select-tab', 'Users')">Manage users</button>
      </div>
    </div>

    <div class="card wide">
      <div class="card-heading">
        <h2>Recent uploads</h2>
        <button v-if="dashboard.recent_uploads.length > 6" class="btn-ghost btn-sm" type="button" @click="emit('select-tab', 'Uploads')">View all uploads</button>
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
        <button v-if="dashboard.recent_audit.length > 6" class="btn-ghost btn-sm" type="button" @click="emit('select-tab', 'Audit')">View all activity</button>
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
</template>
