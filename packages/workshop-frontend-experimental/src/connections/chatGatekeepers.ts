import type { ChatGatekeeperInfo, GadgetFocus, GatekeeperVendorInfo } from '@gadgets/workshop-shared/api'
import type { ConnectionService } from './agentAccess'

/**
 * One connection a chat's agent can see (`Overseer.listChatGatekeepers()`), as what is needed to
 * offer what it draws beside the chat: the whole of it where its gatekeeper draws what it reaches
 * (`hasGadgetUi`), and each item of it the chat's actions changed, which an action naming it offers.
 */
export type ChatGatekeeper = {
  id: number
  /** What it reaches, as its service calls it; empty where that is not known. */
  title: string
  /** Where what it reaches is at its service. */
  url?: string
  /** The service it goes through, where the deployment still offers it. */
  service?: ConnectionService
  /** It draws the whole of what it reaches; undefined until one recorded before the workspace kept that has said. */
  hasGadgetUi?: boolean
  /** The items of it the chat's actions changed (`ActionDescription.location`), in the order they were first changed. */
  items: readonly GadgetFocus[]
}

/** Each vendor by its id, as it is drawn. */
export const servicesOf = (vendors: readonly GatekeeperVendorInfo[]): ReadonlyMap<string, ConnectionService> =>
  new Map(vendors.map(({ id, description }) => [id, { name: description.displayName || id, logoUrl: description.logo?.url, color: description.color }]))

/** Those listed that were recorded before the workspace kept whether they draw (`hasGadgetUi` absent), which are asked. */
export const undescribed = (listed: readonly ChatGatekeeperInfo[]): number[] =>
  listed.flatMap(({ id, hasGadgetUi }) => (hasGadgetUi === undefined ? [id] : []))

/**
 * The connections a chat's agent can see (`listed`), each with what is known of it so far: its
 * service as the deployment draws it (`services`, none until those are read), and whether one
 * recorded before the workspace kept that draws its whole, once it has said (`described`): until
 * then that is not known, and it holds back none of the rest.
 */
export const chatGatekeepersOf = (
  listed: readonly ChatGatekeeperInfo[],
  services: ReadonlyMap<string, ConnectionService>,
  described: (gatekeeperId: number) => boolean | undefined,
): ChatGatekeeper[] =>
  listed.map(({ id, resourceTitle, resourceUrl, creationSpec, hasGadgetUi, items }) => {
    const vendorId = creationSpec.type === 'gatekeeper' || creationSpec.type === 'ambient' ? creationSpec.vendorId : undefined
    const service = vendorId === undefined ? undefined : services.get(vendorId)
    return { id, title: resourceTitle ?? '', ...(resourceUrl && { url: resourceUrl }), ...(service && { service }), hasGadgetUi: hasGadgetUi ?? described(id), items: items ?? [] }
  })

/**
 * `promise`, or a rejection once `ms` have gone by, when `onExpire` is called to let go of what it
 * waits on: no reply is waited for for ever.
 */
export const withDeadline = <T,>(promise: PromiseLike<T>, ms: number, onExpire: () => void): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onExpire()
      reject(new Error('Timed out.'))
    }, ms)
  })
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer))
}

/** Whether `error` is the workspace refusing a session that may only use its gadgets, which asking again will not change. */
export const isUnauthorized = (error: unknown) => error instanceof Error && error.message.startsWith('Unauthorized')
