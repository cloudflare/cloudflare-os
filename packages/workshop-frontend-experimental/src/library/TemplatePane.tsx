import { useMemo, useState } from 'react'
import { useNavigate, useRouter } from '@tanstack/react-router'
import { formatAsideRef } from '@/aside/asideItems'
import { useConnections } from '@/connections/useConnections'
import { useDocumentTitle } from '@/hooks/useDocumentTitle'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { withStar } from './libraryStars'
import { recentlyAdded } from './templateList'
import { TemplatePageView } from './TemplatePageView'
import { templateHold, templateNeeds, templateType, withServices, type Template } from './templates'
import { templateScreenshot } from './templateScreenshot'
import { UseTemplate, type MadeFromTemplate } from './UseTemplate'
import { templateStore, useSharedTemplate, useTemplates } from './useTemplates'
import { useTemplateDownload } from './useTemplateDownload'
import { useTemplateFeaturing } from './useTemplateFeaturing'
import { useTemplateOwner } from './useTemplateOwner'

/** How many others of its kind a template's page goes on to. */
const RELATED = 4

export type TemplatePaneProps = {
  templateId: string
  onOpenTemplate: (template: Template) => void
  /** A template's page, for it to link to so that it can be opened in another tab. */
  templateHref?: (template: Template) => string
  /** Goes back to the templates. */
  onBack: () => void
  /** Something was made from it: show it. */
  onMade: (made: MadeFromTemplate) => void
}

/**
 * One template's page (`TemplatePageView`) over what it shows: the template, whether it is
 * starred, which of the services it needs the user has connected, and the latest created others of
 * its kind. One that is not listed, as one whose link was shared, is read on its own. Use template
 * sets up what it needs and makes it (`UseTemplate`). Its more menu saves it as a file, for a
 * deployment admin features it (`useTemplateFeaturing`), and takes one the user saved out of
 * their library.
 */
export const TemplatePane = ({ templateId, onOpenTemplate, templateHref, onBack, onMade }: TemplatePaneProps) => {
  const { state, setStars } = useTemplates()
  const navigate = useNavigate()
  const router = useRouter()
  const { state: connections } = useConnections()
  const connection = useConnectionNotice()
  const [using, setUsing] = useState(false)
  const templates = state.status === 'ready' ? state.templates : []
  const stars = state.status === 'ready' ? state.stars : []
  const listed = templates.find(({ id }) => id === templateId)
  const shared = useSharedTemplate(templateId, state.status === 'ready' && !listed)
  // One not listed has its services named as the listed have, logos and all.
  const vendors = state.status === 'ready' ? state.vendors : undefined
  const sharedInfo = shared.status === 'ready' ? shared.info : undefined
  const unlisted = useMemo(() => sharedInfo && withServices(sharedInfo, vendors ?? []), [sharedInfo, vendors])
  const template = listed ?? unlisted
  useDocumentTitle(template?.metadata.title ?? 'Blueprint')

  // One the user made can be released to and deleted from the workspace it was made in, while
  // that is there; one whose workspace is gone, or that they uploaded, only deleted, from their account.
  const hold = listed && templateHold(listed)
  const madeIn = hold?.kind === 'workspace' ? hold.workspaceId : undefined
  // The gadget it was made from, whose connections it says something of. One made before that was recorded names none.
  const source = listed?.source?.type === 'workspace' ? listed.source : undefined
  const madeFrom = source?.gadgetId
  // Where it was made, named on its page and gone to from there, with the gadget it was made from
  // open beside, where that is known.
  const madeInPage = (workspaceId: string) => ({
    to: '/workspace/$workspaceId',
    params: { workspaceId },
    search: { open: madeFrom === undefined ? undefined : formatAsideRef({ kind: 'output', workpieceId: madeFrom }) },
  } as const)
  const madeInLink = source && {
    title: source.workspaceTitle,
    href: router.buildLocation(madeInPage(source.workspaceId)).href,
    onOpen: () => void navigate(madeInPage(source.workspaceId)),
  }
  // Deleted, or taken out of the library, there is nothing here to show: back to the templates.
  const owner = useTemplateOwner(madeIn, { onRemoved: onBack })
  // Someone else's that the user saved, as by starring it, is theirs to take out again. One the
  // organization features stays listed either way, so there it is only its star.
  const saved = listed?.saved && !listed.mine && !listed.organization

  const { download, downloading, problem: downloadProblem } = useTemplateDownload()
  const { featuring, problem: featuringProblem } = useTemplateFeaturing(templateId)

  // A service is connected where the user has an account of it that can be used.
  const connected = connections.status === 'ready' && template
    ? new Set(templateNeeds(template).filter(({ vendorId }) => connections.connections.some((each) => each.vendorId === vendorId && each.kind === 'account' && each.account.credentialsValid)).map(({ key }) => key))
    : undefined
  // Until there is one, or it is known there is none.
  const status = template || shared.status === 'gone'
    ? undefined
    : state.status === 'failed' ? { failed: state.message } : shared.status === 'failed' ? { failed: shared.message } : { loading: true as const }

  return (
    <>
      <TemplatePageView
        template={template}
        status={status}
        starred={stars.includes(templateId)}
        onStarredChange={(on) => {
          if (!connection?.blocked()) setStars(withStar(stars, templateId, on))
        }}
        onUse={() => {
          if (!connection?.blocked()) setUsing(true)
        }}
        connected={connected}
        owner={hold && {
          madeIn: madeInLink,
          onEdit: madeIn ? (edits) => owner.edit(templateId, edits, madeFrom) : undefined,
          prepareScreenshot: templateScreenshot,
          readConnections: madeIn && madeFrom !== undefined ? () => templateStore.connections({ workspaceId: madeIn, workpieceId: madeFrom }) : undefined,
          onDelete: () => (madeIn ? owner.remove(templateId) : owner.removeOrphan(templateId)),
          busy: owner.busy !== undefined,
          problem: owner.problem,
          orphaned: hold.kind === 'orphaned',
        }}
        more={{ onDownload: template && download && (() => download(template)), downloading, featuring, onRemove: saved ? () => owner.unsave(templateId) : undefined, removing: owner.busy !== undefined }}
        problem={downloadProblem ?? featuringProblem ?? (hold ? undefined : owner.problem)}
        related={template ? recentlyAdded(templates).filter((other) => other.id !== template.id && templateType(other).id === templateType(template).id).slice(0, RELATED) : []}
        onOpenTemplate={onOpenTemplate}
        templateHref={templateHref}
        onBack={onBack}
      />
      {template && <UseTemplate template={template} open={using} onOpenChange={setUsing} onMade={onMade} />}
    </>
  )
}
