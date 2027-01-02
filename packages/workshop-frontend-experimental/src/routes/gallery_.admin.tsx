import { createFileRoute, useRouter } from '@tanstack/react-router'
import { AdminAreaPages, type AdminAreaSearch } from '@/gallery/AdminAreaPages'
import { isAdminSection } from '@/settings/admin/adminSections'
import { auditFilterOf } from '@/settings/admin/audit/auditFilter'
import { directoryOf } from '@/settings/admin/directory/directorySearch'
import { openReportOf } from '@/settings/admin/reports/reportFilter'

/** The admin area whole, over a fake deployment, at the addresses it has in the app (`?section=`, and what a part's address says beside it). */
export const Route = createFileRoute('/gallery_/admin')({
  validateSearch: (search: Record<string, unknown>): AdminAreaSearch => {
    const section = isAdminSection(search.section) ? search.section : undefined
    return {
      section,
      ...(section === 'reports' && openReportOf(search)),
      ...(section === 'audit' && auditFilterOf(search)),
      ...(section === 'directory' && directoryOf(search)),
    }
  },
  component: () => {
    const search = Route.useSearch()
    const navigate = Route.useNavigate()
    const router = useRouter()
    return (
      <AdminAreaPages
        search={search}
        onSearchChange={(next, replace) => void navigate({ search: next, replace })}
        onClose={() => void navigate({ to: '/gallery', search: { page: 'whole-pages' } })}
        href={(next) => router.buildLocation({ to: '/gallery/admin', search: next }).href}
      />
    )
  },
})
