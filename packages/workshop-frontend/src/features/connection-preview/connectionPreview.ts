import type { RpcStub } from 'capnweb'
import {
  MAX_FOCUS_LABEL_LENGTH,
  type ActionLogEntry, type GadgetFocus, type GatekeeperCreationSpec, type GatekeeperVendorInfo, type Overseer,
  type WorkpieceId,
} from '@gadgets/workshop-shared/api'
import { findResourceType } from '@gadgets/workshop-shared/gatekeeper'
import type { TitledFocus } from '../gadget-focus/paneFocus'

/** A connection's content, or one item of it, that can be drawn beside the chat. */
export type ConnectionPreview = {
  gatekeeperId: WorkpieceId
  /**
   * The one item drawn, by its gatekeeper's name for it: a file of a folder connection. It is the
   * anchor the connection's code is sent to, which draws that item.
   */
  item?: string
  title: string
  /** The title of the connection, which is what a message's focus names, when the item has its own. */
  connectionTitle?: string
  /** The icon of the connection's type of resource, when its vendor gives one. */
  iconUrl?: string
}

// What is not seen and can change how the text beside it reads, as a preview leaves it out of a
// label: control characters and the marks that turn the direction text runs in.
// oxlint-disable-next-line no-control-regex -- matching exactly these characters is the point
const UNSEEN = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu

/**
 * The item `preview` shows as a focus, named by its title as its frame would name it: on one line,
 * with nothing in it that is not seen, cut to what a focus holds at no half of a character.
 */
export const itemFocusOf = ({ item, title }: ConnectionPreview): GadgetFocus | undefined => {
  if (item === undefined) return undefined
  const label = title.replace(/[\t\n\r]+/g, ' ').replace(UNSEEN, '')
  return {
    anchor: item,
    label: label.length > MAX_FOCUS_LABEL_LENGTH
      ? `${label.slice(0, MAX_FOCUS_LABEL_LENGTH - 1).replace(/[\ud800-\udbff]$/, '')}…` : label,
  }
}

/** Lists the vendors with their types of resource, as `AuthenticatedApi.listGatekeeperVendors()` does. */
export type ListVendors = () => PromiseLike<GatekeeperVendorInfo[]>

/** What a connection that offers a preview says of it. */
export type PreviewOffer = Pick<ConnectionPreview, 'iconUrl'>

/** The item `entry` says it changes, which its connection's code draws by itself. */
export const itemOf = (entry: ActionLogEntry) =>
  entry.type === 'action' ? entry.description.location : undefined

/** The preview `offer`ed for `entry`: of the item it changes, or else of the connection it was logged on. */
export const previewOf = (
  gatekeeperId: WorkpieceId, entry: ActionLogEntry, offer?: PreviewOffer,
): ConnectionPreview => {
  const item = itemOf(entry)
  return {
    gatekeeperId,
    item: item?.anchor,
    title: item?.label ?? entry.resourceTitle,
    connectionTitle: item && entry.resourceTitle,
    iconUrl: offer?.iconUrl,
  }
}

/**
 * The preview a sent message's `focus` was on, or undefined when there is none to open. One with
 * changes waiting is among `pending`. Any other is told from what its connection offers (`offer`,
 * which rejects when the connection is gone): a connection with no preview of its own draws its
 * items, each at the anchor that starts with the item's name, and such an item is drawn under the
 * connection's title, the only one the message kept.
 */
export const previewAt = async (
  { gadgetId: gatekeeperId, gadgetTitle: title, spot }: TitledFocus,
  pending: readonly ConnectionPreview[],
  offer: () => Promise<PreviewOffer | undefined>,
): Promise<ConnectionPreview | undefined> => {
  const item = spot?.anchor.split(' ', 1)[0]
  const waiting = pending.find(preview =>
    preview.gatekeeperId === gatekeeperId && (preview.item ?? item) === item)
  if (waiting) return waiting
  const whole = await offer()
  return whole ? { gatekeeperId, title, ...whole } : item === undefined ? undefined : { gatekeeperId, item, title }
}

/** What tells one preview from another: its connection and, of a connection with several, its item. */
export const previewKey = ({ gatekeeperId, item = '' }: Pick<ConnectionPreview, 'gatekeeperId' | 'item'>) =>
  `${gatekeeperId} ${item}`

/** The icon the vendor gives the connection's type of resource. */
const typeIcon = (spec: GatekeeperCreationSpec, vendors: GatekeeperVendorInfo[]) => {
  if (spec.type !== 'gatekeeper') return undefined
  const types = vendors.find(vendor => vendor.id === spec.vendorId)?.supportedResources ?? []
  return findResourceType(types, spec.resourceTypeId, spec.typeUrlPattern)?.icon?.url
}

/** What is offered of a preview, if one is. Rejects when its connection could not be asked. */
export type OffersPreview = (
  overseer: RpcStub<Overseer>, preview: Pick<ConnectionPreview, 'gatekeeperId' | 'item'>,
) => Promise<PreviewOffer | undefined>

/** A workspace's {@link OffersPreview}, told of each connection deleted from the workspace. */
export type WorkspacePreviewOffers = OffersPreview & {
  /** Every asking of `gatekeeperId` from now on rejects, including one already being answered. */
  deleted: (gatekeeperId: WorkpieceId) => void
}

/**
 * The asking of one workspace's connections, where a number means one connection. Each is asked
 * until it answers, then no more for as long as this is kept, by whichever overseer reaches it:
 * describing a resource can cost its gatekeeper calls to its provider. A deleted connection's
 * number is never given to another, so it is gone for as long as this is kept.
 */
export const previewOffers = (listVendors: ListVendors): WorkspacePreviewOffers => {
  const known = new Map<WorkpieceId, Promise<PreviewOffer | undefined>>()
  const gone = new Set<WorkpieceId>()
  let vendors: Promise<GatekeeperVendorInfo[]> | undefined
  const listed = () => vendors ??= Promise.resolve(listVendors()).catch(error => {
    vendors = undefined
    throw error
  })

  const describes = async (overseer: RpcStub<Overseer>, gatekeeperId: WorkpieceId) => {
    const client = overseer.getGatekeeperById(gatekeeperId)
    try {
      const { hasGadgetUi } = await client.describe()
      if (!hasGadgetUi) return undefined
      const spec = await client.getCreationSpec().catch(() => undefined)
      // A preview whose type cannot be told is drawn without an icon.
      return { iconUrl: spec && typeIcon(spec, await listed().catch(() => [])) }
    } finally {
      client[Symbol.dispose]()
    }
  }

  const offers: OffersPreview = async (overseer, { gatekeeperId, item }) => {
    // An action that names an item is itself the offer of that item's preview.
    let offer: PreviewOffer | undefined = {}
    if (item === undefined && !gone.has(gatekeeperId)) {
      let asking = known.get(gatekeeperId)
      if (!asking) {
        known.set(gatekeeperId, asking = describes(overseer, gatekeeperId))
        // Not an answer: the next asking describes the connection again.
        asking.catch(() => known.delete(gatekeeperId))
      }
      offer = await asking
    }
    // Checked again once answered: the connection may have been deleted meanwhile.
    if (gone.has(gatekeeperId)) throw new Error('The connection was deleted from the workspace.')
    return offer
  }
  return Object.assign(offers, {
    deleted: (gatekeeperId: WorkpieceId) => {
      gone.add(gatekeeperId)
      known.delete(gatekeeperId)
    },
  })
}
