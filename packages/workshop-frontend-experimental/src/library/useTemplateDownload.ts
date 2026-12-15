import { useState } from 'react'
import { saveStream } from '@/files/saveStream'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { useTemplateDownloads } from '@/rpc/PublicApiContext'
import { TEMPLATE_FILE_TYPE, templateFileName } from './templateFile'
import type { Template } from './templates'

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Saving a template to the device as a file (`PublicApi.downloadBlueprint()`, which knowing its
 * id is enough for, as reading it is), for another Workshop to upload: its code and what it says
 * of itself, but not its picture. One at a time and not over a lost connection; `problem` is why
 * the last was not saved. `download` is left out where there is no way to, as in a preview.
 */
export const useTemplateDownload = () => {
  const publicApi = useTemplateDownloads()
  const connection = useConnectionNotice()
  const [downloading, setDownloading] = useState(false)
  const [problem, setProblem] = useState<string>()

  const download = ({ id, metadata }: Pick<Template, 'id' | 'metadata'>) => {
    if (downloading || !publicApi) return
    setProblem(undefined)
    if (connection?.blocked()) return
    setDownloading(true)
    saveStream(() => publicApi.downloadBlueprint(id), templateFileName(metadata.title, metadata.version), TEMPLATE_FILE_TYPE).then(
      () => setDownloading(false),
      (error: unknown) => {
        setDownloading(false)
        setProblem(`Couldn’t download the blueprint: ${messageOf(error)}`)
      },
    )
  }

  return { download: publicApi ? download : undefined, downloading, problem }
}
