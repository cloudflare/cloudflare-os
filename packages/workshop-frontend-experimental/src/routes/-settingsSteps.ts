import type { HistoryState, RouterHistory } from '@tanstack/react-router'

/**
 * The history state of a part of the settings gone into from the list of them, on a narrow
 * screen, pushed from `from`. Going back from it, or from any step taken in it, returns to the
 * list (settingsMenuSteps()).
 */
export const intoSettingsPart = (from: HistoryState): HistoryState => ({
  settingsOpenedHere: from.settingsOpenedHere,
  settingsSteps: (from.settingsSteps ?? 0) + 1,
  settingsPartOpenedHere: true,
  settingsPartSteps: 0,
})

/**
 * The history state of a step further into the settings, pushed from `from`: the Audit log
 * narrowed to a workspace, or (with `reportOpenedHere`, from reportFromList()) a report. Going
 * back from it returns to where it was taken from, and the ways back to the list of the parts and
 * out of the settings still go back past it.
 */
export const furtherIntoSettings = (from: HistoryState): HistoryState => ({
  settingsOpenedHere: from.settingsOpenedHere,
  settingsSteps: (from.settingsSteps ?? 0) + 1,
  ...(from.settingsPartOpenedHere && {
    settingsPartOpenedHere: true,
    settingsPartSteps: (from.settingsPartSteps ?? 0) + 1,
  }),
})

/** The history state of a report opened from its list: going back to the list goes back. */
export const reportFromList = (from: HistoryState): HistoryState =>
  ({ ...furtherIntoSettings(from), reportOpenedHere: true })

/**
 * How far back the settings' way out goes from `state`: past every step taken in them to where
 * they were opened, or undefined when they were come to some other way, and it goes home instead.
 */
export const settingsExitSteps = (state: HistoryState): number | undefined =>
  state.settingsOpenedHere ? (state.settingsSteps ?? 0) + 1 : undefined

/**
 * How far back the way to the list of the parts goes from `state`: past every step taken in the
 * part to the list it was gone into from, or undefined when it was not, and the list replaces it.
 */
export const settingsMenuSteps = (state: HistoryState): number | undefined =>
  state.settingsPartOpenedHere ? (state.settingsPartSteps ?? 0) + 1 : undefined

/**
 * Goes back from `state` to the entry the settings started on, past every step taken in them,
 * then calls `then` there: for a part chosen in place, which then replaces that entry, so that
 * going back still leaves the settings.
 */
export const atSettingsStart = (history: RouterHistory, state: HistoryState, then: () => void) => {
  const steps = state.settingsSteps ?? 0
  if (steps === 0) return then()
  const stop = history.subscribe(() => {
    stop()
    then()
  })
  history.go(-steps)
}
