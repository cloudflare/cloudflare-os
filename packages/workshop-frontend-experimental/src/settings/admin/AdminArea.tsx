import type { ReactNode } from 'react'
import { AdminProvider } from './AdminContext'
import { AdminSummaryProvider } from './AdminSummary'

/**
 * What the admin area's page and sidebar both need, around the two of them while `enabled`,
 * which is for an admin who has the area open: the deployment's admin capability, one for the
 * visit, and what waits for an admin, read over it.
 */
export const AdminArea = ({ enabled, children }: { enabled: boolean; children: ReactNode }) => (
  <AdminProvider enabled={enabled}>
    <AdminSummaryProvider>{children}</AdminSummaryProvider>
  </AdminProvider>
)
