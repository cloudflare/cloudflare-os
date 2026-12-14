import { webUrl } from '@gadgets/ui'

export type ResourceLinkProps = {
  title: string
  url?: string
  /**
   * Shows it beside the chat, as its service's own code draws it, in place of going to it there:
   * the pane that shows it goes there from its menu.
   */
  onOpen?: () => void
}

const LINK = 'self-start truncate text-sm text-kumo-subtle underline underline-offset-2'

/** The external resource something acts on: shown beside the chat where it can be, else linked when it has a web address. */
export const ResourceLink = ({ title, url, onOpen }: ResourceLinkProps) => {
  if (onOpen) return <button type="button" onClick={onOpen} className={`${LINK} cursor-pointer text-start hover:text-kumo-default`}>{title}</button>
  const href = webUrl(url)
  return href
    ? <a href={href} target="_blank" rel="noreferrer noopener" className={LINK}>{title}</a>
    : <span className="truncate text-sm text-kumo-subtle">{title}</span>
}
