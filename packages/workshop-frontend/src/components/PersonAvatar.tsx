import { useState, useEffect, useRef } from 'react'
import { RpcStub } from 'capnweb'
import { AuthenticatedApi } from '@gadgets/workshop-shared/api'
import { useAvatar } from '../useAvatar'

export function initials(name: string): string {
  return name.split(' ').map(part => part[0]).join('').slice(0, 2).toUpperCase()
}

/** A person's avatar image, or their initials on a neutral fill while it has none. */
export function PersonAvatar({
  api,
  userId,
  name,
  size = 32,
}: {
  api: RpcStub<AuthenticatedApi>
  userId: string
  name: string
  size?: number
}) {
  const elementRef = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    const element = elementRef.current
    if (!element) return
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        setVisible(true)
        observer.disconnect()
      }
    }, { rootMargin: '100px' })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const url = useAvatar(api, visible ? userId : null)
  return (
    <div
      ref={elementRef}
      className="relative grid shrink-0 place-items-center overflow-hidden rounded-full bg-kumo-fill font-semibold text-kumo-strong ring-1 ring-inset ring-kumo-line/60"
      style={{ width: size, height: size, fontSize: Math.round(Math.min(12, Math.max(9, size * 0.36))) }}
    >
      {url ? (
        <img src={url} alt="" className="h-full w-full object-cover" />
      ) : (
        // One letter fits a row's 16px avatar; two crowd it.
        initials(name).slice(0, size < 20 ? 1 : 2)
      )}
    </div>
  )
}
