import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import { cn } from '@cloudflare/kumo/utils'

export type MaskIconProps = {
  src: string
  className?: string
  /**
   * Drawn in its place where the image cannot be had as a mask: a browser fetches a mask from
   * another site only where that site allows it (CORS), and draws nothing otherwise.
   */
  fallback?: ReactNode
}

/**
 * A one-colour icon from an image's address, drawn in the text's colour as the app's icons are, so
 * that it is subtle, current or pointed at as the icons beside it are. As big as one of those.
 */
export const MaskIcon = ({ src, className, fallback }: MaskIconProps) => {
  const [failed, setFailed] = useState<string>()
  const falls = fallback !== undefined
  useEffect(() => {
    if (!falls) return
    // Fetched as a mask is, so that it fails where the mask would.
    const image = new Image()
    const fail = () => setFailed(src)
    image.crossOrigin = 'anonymous'
    image.addEventListener('error', fail)
    image.src = src
    return () => image.removeEventListener('error', fail)
  }, [src, falls])
  if (falls && failed === src) return fallback
  // Quoted and escaped, as it goes into `url("…")`.
  const mask = `url("${src.replace(/[\\"]/g, '\\$&')}") center / contain no-repeat`
  const style: CSSProperties = { mask, WebkitMask: mask }
  return <span aria-hidden="true" className={cn('size-[1.125em] shrink-0 bg-current', className)} style={style} />
}
