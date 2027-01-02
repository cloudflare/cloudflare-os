import { describe, expect, it } from 'vitest'
import { ACCESS_SIGNED_IN_PATH } from '@/rpc/accessSession'
import route from './signed-in.tsx?raw'

describe('the signed-in route', () => {
  it('is at the path the sign-in window is sent to', () => {
    expect(route).toContain(`createFileRoute('${ACCESS_SIGNED_IN_PATH}')`)
  })
})
