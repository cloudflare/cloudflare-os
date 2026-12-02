import { createFileRoute } from '@tanstack/react-router'

/**
 * A place in a gatekeeper's management app: whatever follows the app's own address is the app's
 * path (`_splat`), which the app's page (`apps.$appId`) reads and gives the app. Nothing is drawn
 * here, so going from one place in the app to another keeps its page, and the app's frame, as it is.
 */
export const Route = createFileRoute('/_app/apps/$appId/$')({})
