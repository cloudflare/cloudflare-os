import { useEffect, useRef, useState } from 'react'
import type { OutputSummary } from '@gadgets/workshop-shared/api'
import { useDocumentTitle } from '@/hooks/useDocumentTitle'
import { useListView } from '@gadgets/ui'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { templatable } from './libraryEdits'
import { outputKey, outputTitle } from './libraryList'
import { CreateTemplate } from './CreateTemplate'
import { templateList } from './templateList'
import type { Template } from './templates'
import { DISCOVER_TAB, TemplateStoreView } from './TemplateStoreView'
import { useLibrary } from './OutputsFeedContext'
import { templateStore, useTemplates } from './useTemplates'

export type TemplateStorePaneProps = {
  /** The tab that is showing; the front when none is said. */
  tab?: string
  onTabChange: (tab: string) => void
  /** Goes to a template's page, which reads it by its id. */
  onOpenTemplate: (template: Pick<Template, 'id'>) => void
  /** A template's page, for it to link to so that it can be opened in another tab. */
  templateHref?: (template: Template) => string
  /** Goes back to the library. */
  onBack: () => void
}

const NONE: Template[] = []

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * The templates' page (`TemplateStoreView`) over what it shows: the templates there are (the
 * deployment's featured blueprints, the user's saved ones and what they created) and how they are
 * listed, which can be narrowed to the starred (the backend's stars); and the user's gadgets, which
 * Create template lists, the one chosen made into a template as a gadget's own More menu does
 * (`CreateTemplate`). A template uploaded from a file is shown on its page once it is in, which
 * is where it is used and deleted from.
 */
export const TemplateStorePane = ({ tab = DISCOVER_TAB, onTabChange, onOpenTemplate, templateHref, onBack }: TemplateStorePaneProps) => {
  const { state, reload } = useTemplates()
  const templates = state.status === 'ready' ? state.templates : NONE
  const stars = state.status === 'ready' ? state.stars : []
  const list = useListView('templates', templateList(templates, new Set(stars)))
  const library = useLibrary()
  // The gadget chosen to make a template from, kept while its dialog closes.
  const [creating, setCreating] = useState<{ app: OutputSummary; open: boolean }>()
  const connection = useConnectionNotice()
  // An upload under way, or why the last was not taken in.
  const [upload, setUpload] = useState<{ uploading?: true; problem?: string }>({})
  // Whether this page is still the one shown, for an upload that ends after it was left.
  const here = useRef(false)
  useEffect(() => {
    here.current = true
    return () => {
      here.current = false
    }
  }, [])
  useDocumentTitle('Blueprints')

  const uploadTemplate = (file: File) => {
    if (upload.uploading) return
    setUpload({})
    // Asked for by the user: not tried over a lost connection, which says so itself.
    if (connection?.blocked()) return
    setUpload({ uploading: true })
    templateStore.upload(file.stream() as ReadableStream<Uint8Array>).then(
      (id) => {
        setUpload({})
        // By the id it was given, whether or not the list has it yet: its page reads it for itself.
        // Only from here: whoever has gone on to something else meanwhile is not taken from it,
        // and finds the template among their own.
        if (here.current) onOpenTemplate({ id })
      },
      (error: unknown) => setUpload({ problem: `Couldn’t upload ${file.name}: ${messageOf(error)}` }),
    )
  }

  return (
    <>
    <TemplateStoreView
      tab={tab}
      onTabChange={onTabChange}
      templates={templates}
      status={state.status === 'loading' ? { loading: true } : state.status === 'failed' ? { failed: state.message, onRetry: () => void reload() } : undefined}
      list={list}
      onOpenTemplate={onOpenTemplate}
      templateHref={templateHref}
      onBack={onBack}
      apps={library.status === 'ready' ? templatable(library.outputs) : library.status === 'failed' ? [] : undefined}
      onCreateTemplate={(app) => setCreating({ app, open: true })}
      onUpload={uploadTemplate}
      uploading={upload.uploading}
      problem={upload.problem}
    />
    {creating && (
      <CreateTemplate
        key={outputKey(creating.app)}
        gadget={{ workspaceId: creating.app.workspaceId, workpieceId: creating.app.workpieceId, title: outputTitle(creating.app) }}
        open={creating.open}
        onOpenChange={(open) => setCreating((current) => current && { ...current, open })}
      />
    )}
    </>
  )
}
