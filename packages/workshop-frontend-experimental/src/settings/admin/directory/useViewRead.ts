import { useEffect, useEffectEvent, useState } from 'react'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { viewFailureOf, type ViewFailure } from './directoryText'

/** Where one read of a view stands. With neither an answer nor a failure it has not answered yet. */
export type ViewRead<Answer> = {
  /** What it last answered, which stays while it is asked again. */
  answer?: Answer
  /** Why the latest asking failed. */
  failure?: ViewFailure
  /** It is being asked, for the first time or again, and that asking has not answered yet. */
  busy: boolean
  /** Asks the same view again: after a failure that was not a refusal, or for what may have changed since. */
  retry: () => void
}

/**
 * One read of an admin view, made once it is `wanted`, which is when what shows it is on screen.
 * Every call on a view is a record in the audit log, so it is not made ahead of then, and not
 * again for being wanted again: the answer is kept for as long as whoever calls this is there,
 * which should be as long as the view is held. Another view is asked afresh.
 */
export const useViewRead = <View extends object, Answer>(view: View | undefined, read: (view: View) => PromiseLike<Answer>, wanted: boolean): ViewRead<Answer> => {
  const notice = useConnectionNotice()
  // One object for each asking, which a failure is told from an earlier asking's by. The view is
  // in it, as a stub looks callable to whatever might call a function it is given.
  const [asked, setAsked] = useState<{ view: View }>()
  const [answer, setAnswer] = useState<{ asked: object; answer: Answer }>()
  const [failed, setFailed] = useState<{ asked: object; failure: ViewFailure }>()
  if (view && wanted && asked?.view !== view) setAsked({ view })

  const call = useEffectEvent(read)
  useEffect(() => {
    if (!asked) return
    let current = true
    call(asked.view).then(
      (said) => {
        if (current) setAnswer({ asked, answer: said })
      },
      (error: unknown) => {
        if (current) setFailed({ asked, failure: viewFailureOf(error) })
      },
    )
    return () => {
      current = false
    }
  }, [asked])

  return {
    answer: answer?.answer,
    failure: failed && failed.asked === asked ? failed.failure : undefined,
    busy: asked !== undefined && answer?.asked !== asked && failed?.asked !== asked,
    retry: () => {
      // Nothing is asked over a lost connection, which could only fail again.
      if (asked && !notice?.blocked()) setAsked({ view: asked.view })
    },
  }
}
