import { useEffect, useMemo, useState } from 'react'
import type { CodeBrowserProps } from '@/blocks/CodeBrowser'
import { TEXT_SHOWN } from '@/aside/filePreview'
import { useShownBytes } from '@/aside/useFilePreview'
import { saveBytes } from '@/files/saveBytes'
import { useApi } from '@/rpc/ApiContext'
import { readCodeBytes, saveCodeBytes } from './codeReads'
import type { CodeFileState } from './useGadgetCode'

const SIZE = new Intl.NumberFormat('en', { notation: 'compact', style: 'unit', unit: 'byte', unitDisplay: 'narrow' })
// A PDF says so in its name and in its first bytes, whichever way it arrives.
const isPdf = (name: string, text: string) => /\.pdf$/i.test(name) && text.startsWith('%PDF-')
// Past this a file is not read to be shown, only offered to download: reading it would hold it all.
const SHOWN_MOST = 32 * 1024 * 1024
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * The shown file of a gadget's code as `CodeBrowser` shows it: one that is not text read from its
 * blob (`readCodeBytes`) and shown as what it is, as a file sent in a chat is (`useShownBytes`), a
 * picture as a picture and a PDF as its pages; anything else as it is. A PDF written all in plain
 * characters, as one a script makes can be, comes as text, and is shown as its pages too: its
 * text is its bytes. Text too long to show whole is shown as one sent in a chat is, only its
 * beginning, and downloaded whole. `retry` reads it again, after it failed.
 */
export const useCodeFile = (workspaceId: string, path: string | undefined, file: CodeFileState): { file: CodeBrowserProps['file']; retry: () => void } => {
  const { api, reconnecting } = useApi()
  const open = useMemo(() => () => api.openWorkspace(workspaceId), [api, workspaceId])
  const bytesFile = file.status === 'bytes' ? file.blob : undefined
  const tooLarge = bytesFile !== undefined && bytesFile.byteLength > SHOWN_MOST
  const blob = tooLarge ? undefined : bytesFile
  const oid = blob?.oid
  const byteLength = blob?.byteLength ?? 0
  const [read, setRead] = useState<{ oid: string; bytes?: Uint8Array; failed?: string }>()
  const [attempt, setAttempt] = useState(0)
  // Why the last download of one too large to show failed, said in its place until another is tried.
  const [saveFailed, setSaveFailed] = useState<{ oid: string; message: string }>()

  useEffect(() => {
    if (oid === undefined || reconnecting) return
    let current = true
    readCodeBytes(open, { oid, byteLength }).then(
      (bytes) => current && setRead({ oid, bytes }),
      (error: unknown) => current && setRead({ oid, failed: messageOf(error) }),
    )
    return () => { current = false }
  }, [open, reconnecting, oid, byteLength, attempt])

  const name = path?.slice(path.lastIndexOf('/') + 1) ?? ''
  // Text shown as its bytes would be: a PDF as its pages, and text too long to show whole as only
  // its beginning, with all of it to download, however it arrived.
  const asBytes = file.status === 'text' && (isPdf(name, file.text) || file.text.length > TEXT_SHOWN) ? file.text : undefined
  const textBytes = useMemo(() => asBytes === undefined ? undefined : new TextEncoder().encode(asBytes), [asBytes])
  const done = read?.oid === oid ? read : undefined
  const bytes = textBytes ?? done?.bytes
  const shown = useShownBytes({ name, mimeType: '' }, bytes)

  const retry = () => {
    setRead(undefined)
    setAttempt((count) => count + 1)
  }
  if (file.status !== 'bytes' && textBytes === undefined) return { file, retry }
  if (tooLarge) {
    const whole = bytesFile
    const save = () => {
      setSaveFailed(undefined)
      saveCodeBytes(open, whole, name).catch((error: unknown) => setSaveFailed({ oid: whole.oid, message: messageOf(error) }))
    }
    const failed = saveFailed?.oid === whole.oid ? `Couldn’t download it: ${saveFailed.message}` : undefined
    return { file: { status: 'preview', preview: { kind: 'none' }, details: failed ?? `${SIZE.format(whole.byteLength)}, too large to show here`, onDownload: save }, retry }
  }
  if (done?.failed !== undefined) return { file: { status: 'failed', message: done.failed }, retry }
  if (!bytes || !shown) return { file: { status: 'loading' }, retry }
  return { file: { status: 'preview', preview: shown, details: SIZE.format(bytes.length), onDownload: () => saveBytes(bytes, name) }, retry }
}
