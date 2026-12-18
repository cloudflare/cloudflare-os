import { CaretRight } from '@phosphor-icons/react'

/** The caret of a row that expands, pointing down while it is expanded. */
const DisclosureCaret = ({ expanded }: { expanded: boolean }) => (
  <CaretRight
    size={11}
    weight="bold"
    aria-hidden
    className={['text-kumo-inactive transition-transform duration-150', expanded ? 'rotate-90' : ''].join(' ')}
  />
)

export default DisclosureCaret
