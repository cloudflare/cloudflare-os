/**
 * Sends for `key` once what was last sent for it has settled, done or refused, so that what is
 * sent for one key lands in the order it was asked for. `turns` keeps the last of each.
 */
export const inTurn = <Result>(turns: Map<string, Promise<unknown>>, key: string, send: () => Promise<Result>): Promise<Result> => {
  const turn = (turns.get(key) ?? Promise.resolve()).then(send, send)
  turns.set(key, turn)
  return turn
}
