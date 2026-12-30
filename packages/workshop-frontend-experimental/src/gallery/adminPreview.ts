import type { AdminApi, AdminSettingsView } from '@gadgets/workshop-shared/api'
import type { AdminCapability } from '@/settings/admin/AdminContext'

const previewAdminSettings = {
  superAdmin: true,
  admins: ['ada', 'grace'],
  superAdmins: ['ada'],
  adminWorkspaceWrites: false,
  signupsEnabled: true,
  userSearchEnabled: false,
  snapshotSharingEnabled: true,
  adminWorkspaceAccess: { effective: 'metadata', chosen: 'metadata', max: 'metadata' } as const,
  adminAuditRetentionDays: { effective: 365, chosen: 365, min: 90 },
  feedbackReportRetentionDays: { effective: 90, chosen: 90, min: 90 },
  siteName: '',
  instanceInstructions: 'ACME Corp is a logistics company. Prefer metric units.',
  announcement: '',
  banner: { text: 'Scheduled maintenance on Saturday from 9:00 UTC.', color: 'warning' as const },
  accentColor: '',
  restrictedWebFetchHosts: ['docs.example.com', 'status.example.com'],
  restrictedWebFetchApprovals: false,
  resourceVendors: [],
  formats: [],
}

/** The deployment's settings the admin parts' previews start from, as `AdminApi.getSettings()` gives them. */
export const PREVIEW_ADMIN_SETTINGS: AdminSettingsView = previewAdminSettings

type Methods = { [Method in keyof AdminApi]?: (...args: Parameters<AdminApi[Method]>) => ReturnType<AdminApi[Method]> }

// What each preview capability answers with, for one to be made of several (`joinPreviewAdmins`).
const answers = new WeakMap<object, Methods>()

/**
 * An admin capability for the gallery, with `methods` in place of the server's (which should take
 * a moment, `previewDelay`, as a call does): a call to any other is refused.
 */
export const previewAdmin = (methods: Methods): AdminCapability => {
  const target: Record<PropertyKey, unknown> = { ...methods, [Symbol.dispose]: () => {} }
  const admin = new Proxy(target, {
    get: (own, key) => {
      if (key in own) return own[key]
      // Not a promise, and nothing else a symbol asks after.
      if (key === 'then' || typeof key === 'symbol') return undefined
      return () => Promise.reject(new Error(`The preview can’t ${String(key)}.`))
    },
  }) as unknown as AdminCapability
  answers.set(admin, methods)
  return admin
}

/**
 * One capability that answers as each of `admins` does, the later of two that both answer a call
 * answering it: for the whole admin area, whose parts each have a fake server of their own.
 */
export const joinPreviewAdmins = (...admins: AdminCapability[]): AdminCapability =>
  previewAdmin(Object.assign({}, ...admins.map((admin) => answers.get(admin))) as Methods)

/** A while, as a call over the connection takes. */
export const previewDelay = () => new Promise<void>((resolve) => setTimeout(resolve, 600))

/** A promise that never settles, for a part shown as it loads. */
export const never = <T,>() => new Promise<T>(() => {})
