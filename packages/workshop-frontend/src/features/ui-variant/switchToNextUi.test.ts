// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { NEXT_UI_VARIANT, UI_VARIANT_COOKIE } from '@gadgets/workshop-shared/feature-flags'
import { switchToNextUi } from './switchToNextUi'

const NEXT_UI_COOKIE = `${UI_VARIANT_COOKIE}=${NEXT_UI_VARIANT}`

describe('switchToNextUi', () => {
  afterEach(() => {
    document.cookie = `${NEXT_UI_COOKIE}; Path=/; Max-Age=0`
  })

  it('sets the cookie and reloads, each time it is asked', () => {
    const reload = vi.fn<() => void>()
    switchToNextUi(reload)
    expect(document.cookie).toContain(NEXT_UI_COOKIE)
    switchToNextUi(reload)
    expect(reload).toHaveBeenCalledTimes(2)
  })
})
