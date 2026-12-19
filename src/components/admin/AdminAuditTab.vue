<script setup lang="ts">
import { computed, ref } from 'vue'
import type { AdminAuditEntry } from '../../lib/api'
import CustomSelect, { type SelectOption } from '../CustomSelect.vue'
import StatusBadge from '../StatusBadge.vue'
import {
  ADMIN_PAGE_SIZE,
  auditStatusLabel,
  auditStatusVariant,
  clampPage,
  formatPageLabel,
  isAuditFailed,
  pageCount,
  ts,
} from './admin-utils'

const props = defineProps<{
  audit: AdminAuditEntry[]
  loading: boolean
}>()

const auditSearch = ref('')
const auditStatusFilter = ref<'all' | 'success' | 'failed'>('all')
const currentPage = ref(1)

const auditStatusOptions: SelectOption[] = [
  { value: 'all', label: 'All statuses' },
  { value: 'success', label: 'Success' },
  { value: 'failed', label: 'Failed' },
]

const filteredAudit = computed(() => {
  const q = auditSearch.value.trim().toLowerCase()
  return props.audit.filter((entry) => {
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
const totalPages = computed(() => pageCount(filteredAudit.value.length, ADMIN_PAGE_SIZE))
const safePage = computed(() => clampPage(currentPage.value, filteredAudit.value.length, ADMIN_PAGE_SIZE))
const pagedAudit = computed(() => filteredAudit.value.slice((safePage.value - 1) * ADMIN_PAGE_SIZE, safePage.value * ADMIN_PAGE_SIZE))

function clearAuditFilters() {
  auditSearch.value = ''
  auditStatusFilter.value = 'all'
  currentPage.value = 1
}

function setPage(next: number) {
  currentPage.value = clampPage(next, filteredAudit.value.length, ADMIN_PAGE_SIZE)
}
</script>

<template>
  <section class="card">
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
      <span>{{ formatPageLabel(safePage, filteredAudit.length, ADMIN_PAGE_SIZE) }}</span>
      <div>
        <button class="btn-ghost" type="button" :disabled="safePage <= 1" @click="setPage(safePage - 1)">Previous</button>
        <button class="btn-ghost" type="button" :disabled="safePage >= totalPages" @click="setPage(safePage + 1)">Next</button>
      </div>
    </div>
  </section>
</template>
