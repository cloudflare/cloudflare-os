import { createFileRoute } from '@tanstack/react-router'
import { AdminUserDetail } from '../features/user-management/AdminUserDetail'

/**
 * One account's usage and limits, at /admin/users/<token>.
 *
 * `admin_` rather than `admin`: its own page rather than a panel inside the admin page's tabs, so
 * an account has a URL of its own -- addressed by the opaque handle the account list shows, never
 * by an email address.
 */
export const Route = createFileRoute('/admin_/users/$token')({
  component: function AdminUserRoute() {
    const { token } = Route.useParams()
    return <AdminUserDetail token={token} />
  },
})
