export type DemoRole = 'admin' | 'user'

export interface DemoUploadProgress {
  phase: 'encrypting' | 'uploading' | 'processing' | 'complete'
  percent: number
}

export interface DemoRuntimeHooks {
  uploadForm: (
    form: FormData,
    headers: Record<string, string>,
    onProgress?: (progress: DemoUploadProgress) => void,
    signal?: AbortSignal,
  ) => Promise<string>
  resolveDirectMediaUrl: (fileNameOrPath: string) => string | null
  loginAsDemoRole: (role: DemoRole) => Promise<void>
  switchDemoRole: (role: DemoRole) => Promise<void>
  resetDemoData: () => Promise<void>
}

let activeHooks: DemoRuntimeHooks | null = null

export function registerDemoRuntimeHooks(hooks: DemoRuntimeHooks | null): void {
  activeHooks = hooks
}

export function getDemoRuntimeHooks(): DemoRuntimeHooks | null {
  return activeHooks
}
