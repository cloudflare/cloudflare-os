import { createFileRoute } from '@tanstack/react-router'
import { AccessSignedInPage } from '../features/stale-session/AccessSignedInPage'

export const Route = createFileRoute('/signed-in')({
  component: AccessSignedInPage,
})
