import { useEffect } from 'react'
import { useNavigate, useRouterState } from '@tanstack/react-router'
import type { NewChatSearch } from './_app/index'

/**
 * What home's composer starts with written in it as the page opens: what the page before had to
 * ask for (the history state's `draft`), or else what the link followed here does (`prompt`, from
 * `?prompt=`). Read as the page is first drawn. It is the draft from then on, which is kept as it
 * is changed, so it is taken out of the address and this step of the history, in place: a reload
 * then has the draft as it was left rather than as it started.
 */
export const useOpeningDraft = (prompt: string | undefined): string | undefined => {
  const navigate = useNavigate()
  const draft = useRouterState({ select: ({ location }) => location.state.draft }) ?? prompt
  useEffect(() => {
    if (draft === undefined) return
    void navigate({ to: '/', search: (previous: NewChatSearch) => ({ ...previous, prompt: undefined }), state: (previous) => ({ ...previous, draft: undefined }), replace: true })
  }, [draft, navigate])
  return draft
}
