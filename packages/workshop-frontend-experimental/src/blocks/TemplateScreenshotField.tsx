import { useId, useRef, useState } from 'react'
import { Image03Icon } from '@/components/icons'
import { Button } from '@gadgets/ui'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { TemplatePreview } from './TemplatePreview'

/**
 * What is to become of a template's picture: a new one (the image, made ready), the one it has
 * taken away (`null`), or left as it is (`undefined`).
 */
export type TemplatePicture = Blob | null | undefined

/** Makes the picture an image chosen from the device is kept as, rejecting with why it cannot be one. */
export type PreparePicture = (file: File) => Promise<Blob>

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * What a template's dialog keeps of its picture while it is open: what was chosen (`picture`),
 * whether an image is still being made ready (`preparing`), which what the dialog does waits for,
 * and what `TemplateScreenshotField` is drawn with (`field`).
 */
export const useTemplatePicture = (prepare: PreparePicture) => {
  const [picture, setPicture] = useState<TemplatePicture>()
  const [preparing, setPreparing] = useState(false)
  const [problem, setProblem] = useState<string>()
  // The latest image chosen, so that one made ready after another was chosen is dropped.
  const latest = useRef(0)

  const choose = (file: File) => {
    const chosen = ++latest.current
    setProblem(undefined)
    setPreparing(true)
    prepare(file).then(
      (made) => {
        if (chosen !== latest.current) return
        setPicture(made)
        setPreparing(false)
      },
      (error: unknown) => {
        if (chosen !== latest.current) return
        setProblem(messageOf(error))
        setPreparing(false)
      },
    )
  }

  return { picture, preparing, field: { picture, preparing, problem, onChoose: choose, onPictureChange: setPicture } }
}

export type TemplateScreenshotFieldProps = ReturnType<typeof useTemplatePicture>['field'] & {
  /** The picture the template has now, by its address, where it has one. */
  current?: string
  /** Nothing can be chosen, as while the dialog it is in is saving. */
  disabled?: boolean
}

/**
 * A template's picture, in the dialog that creates or edits it: what it will be shown with (the
 * image chosen, the one it has, or a sketch where it has none), and the ways to choose an image
 * from the device and to take the picture away. It is optional: a template with none is shown as
 * a sketch of what it makes.
 */
export const TemplateScreenshotField = ({ picture, preparing, problem, onChoose, onPictureChange, current, disabled = false }: TemplateScreenshotFieldProps) => {
  const input = useRef<HTMLInputElement>(null)
  const labelId = useId()
  const chosen = useObjectUrl(picture ?? undefined, 'image/jpeg')
  // One just chosen until its address is made shows what was there before, rather than a sketch.
  const src = picture === null ? undefined : chosen ?? current
  return (
    <div role="group" aria-labelledby={labelId} className="flex flex-col gap-1.5">
      <span id={labelId} className="text-sm font-medium text-kumo-default">Picture</span>
      <div className="flex items-center gap-4">
        {/* A picture's shape, small: the sketch is sized by its text. */}
        <TemplatePreview src={src} className="aspect-video w-36 rounded-xl text-[0.5rem] ring-1 ring-kumo-line" />
        <div className="flex min-w-0 flex-1 flex-col items-start gap-2">
          <p className="text-sm text-pretty text-kumo-subtle">
            {picture === null && current
              ? 'Its picture is taken away when you save.'
              : 'Optional. A picture of what it makes, shown on the blueprint’s page.'}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button icon={Image03Icon} disabled={disabled || preparing} onClick={() => input.current?.click()}>
              {preparing ? 'Preparing…' : src ? 'Change' : 'Upload'}
            </Button>
            {/* One only just chosen is let go of; the one it has is taken away once saved, until then it can be kept after all. */}
            {src && <Button variant="ghost" disabled={disabled || preparing} onClick={() => onPictureChange(current ? null : undefined)}>Remove</Button>}
            {!src && picture === null && current && <Button variant="ghost" disabled={disabled || preparing} onClick={() => onPictureChange(undefined)}>Keep it</Button>}
          </div>
        </div>
      </div>
      {problem && <p role="alert" className="text-sm text-kumo-danger">{problem}</p>}
      <input
        ref={input}
        type="file"
        accept="image/*"
        hidden
        // The button is what is reached and named.
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          const file = event.target.files?.[0]
          // Emptied, so that choosing the same image again is still a change.
          event.target.value = ''
          if (file) onChoose(file)
        }}
      />
    </div>
  )
}
