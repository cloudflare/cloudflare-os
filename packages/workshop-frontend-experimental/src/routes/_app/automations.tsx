import { createFileRoute, redirect } from '@tanstack/react-router'

/**
 * Automations now live inside Library (`/library?tab=automations`). Keep `/automations` and
 * `/automations?q=<query>` redirecting there so existing links and bookmarks keep working.
 */
export const Route = createFileRoute('/_app/automations')({
  validateSearch: (search: Record<string, unknown>): { q?: string } => ({ q: typeof search.q === 'string' && search.q !== '' ? search.q : undefined }),
  beforeLoad: ({ search }) => {
    throw redirect({ to: '/library', search: { tab: 'automations', ...(search.q ? { q: search.q } : {}) }, replace: true })
  },
})
