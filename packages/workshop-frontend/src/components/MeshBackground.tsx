import { useId } from 'react'

/** A repeating, theme-aware hex texture that fills its container at any height. */
const MeshBackground = () => {
  const patternId = useId()

  return (
    <svg aria-hidden="true" className="absolute inset-0 h-full w-full text-kumo-line opacity-50">
      <defs>
        <pattern id={patternId} width="90" height="52" patternUnits="userSpaceOnUse">
          <path
            d="M15 0H45L60 26L45 52H15L0 26Z M60 26H90"
            fill="none"
            stroke="currentColor"
            strokeWidth="1"
          />
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill={`url(#${patternId})`} />
    </svg>
  )
}

export default MeshBackground
