import type { SearchEntry } from '@/blocks/SearchDialog'
import { adminNavGroups, type AdminSection } from './adminSections'

/**
 * A way to each part of the admin area, found by typing, for one of the deployment's admins:
 * nothing of the deployment's is changed from search, as what it changes is everyone's. Reports
 * is among them only where feedback reports are shown (`reports`).
 */
export const adminSectionEntries = (reports: boolean, onOpen: (section: AdminSection) => void): SearchEntry[] =>
  adminNavGroups({ reports }).flatMap(({ items }) => items).map(({ id, label, summary, icon: Icon }) => ({
    key: `admin:${id}`,
    group: 'Go to',
    title: id === 'overview' ? 'Admin' : `Admin › ${label}`,
    keywords: ['admin', 'deployment', summary],
    icon: <Icon />,
    onSelect: () => onOpen(id),
  }))
