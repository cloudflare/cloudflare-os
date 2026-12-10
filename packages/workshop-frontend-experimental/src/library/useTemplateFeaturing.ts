import { useEffect, useState, useSyncExternalStore } from 'react'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import type { AdminCapability } from '@/settings/admin/AdminContext'
import { useIsAdmin } from '@/settings/admin/useIsAdmin'
import { TemplateFeaturing, type TemplateFeaturingSnapshot } from './TemplateFeaturing'
import { templateStore } from './useTemplates'

const NOTHING: TemplateFeaturingSnapshot = { busy: false }
const noSubscription = () => () => {}
const nothing = () => NOTHING

/**
 * Featuring a template (`TemplateFeaturing`), for a deployment admin and nobody else: whether the
 * deployment features it, and the way to change that, or nothing where it cannot be featured or
 * the viewer is no admin. It asks for an admin capability of its own while the template's page is
 * up (pipelined, let go of as the page goes or the connection is made again), as it is outside the
 * settings, so that what is done there is one session in the audit log. A change made, the
 * templates are read again, as the featured are the organization's own. Not over a lost connection.
 */
export const useTemplateFeaturing = (templateId: string) => {
  const { api, reconnecting } = useApi()
  const admin = useIsAdmin()
  const connection = useConnectionNotice()
  // With what it was made for, so that another template, or a new connection, shows nothing of the last.
  const [held, setHeld] = useState<{ api: object; templateId: string; featuring: TemplateFeaturing }>()

  useEffect(() => {
    // Over a lost connection it could only fail; the new connection's `api` asks again.
    if (!admin || reconnecting) return
    // Disposing the promise disposes what it resolves to.
    const capability = api.getAdminApi() as AdminCapability
    const featuring = new TemplateFeaturing(capability, templateId, () => void templateStore.reload())
    setHeld({ api, templateId, featuring })
    void featuring.read()
    return () => {
      featuring.stop()
      capability[Symbol.dispose]()
    }
  }, [api, reconnecting, admin, templateId])

  const featuring = admin && held?.api === api && held.templateId === templateId ? held.featuring : undefined
  const { featured, busy, problem } = useSyncExternalStore(featuring?.subscribe ?? noSubscription, featuring?.getSnapshot ?? nothing)

  return {
    featuring: featuring && featured !== undefined
      ? {
          featured,
          busy,
          onFeaturedChange: (next: boolean) => {
            if (!connection?.blocked()) void featuring.set(next)
          },
        }
      : undefined,
    problem,
  }
}
