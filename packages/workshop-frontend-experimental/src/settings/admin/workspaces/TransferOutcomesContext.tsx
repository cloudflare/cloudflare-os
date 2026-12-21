import { createContext, useContext, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import { NO_TRANSFER_OUTCOMES, type TransferOutcomes } from './transferRequests'

type Held = readonly [TransferOutcomes, Dispatch<SetStateAction<TransferOutcomes>>]

const TransferOutcomesContext = createContext<Held | null>(null)

/**
 * Keeps what the Workspaces part remembers of its transfers (`TransferOutcomes`) for the visit
 * to the settings, above the parts: one asked for goes on while another part shows, and a
 * decision made in the Audit part is one the Workspaces part hears of.
 */
export const TransferOutcomesProvider = ({ children }: { children: ReactNode }) => {
  const held = useState(NO_TRANSFER_OUTCOMES)
  return <TransferOutcomesContext value={held}>{children}</TransferOutcomesContext>
}

/** What is remembered of the transfers, and the way to change it, as a state setter does. Only beneath an admin provider. */
export const useTransferOutcomes = (): Held => {
  const held = useContext(TransferOutcomesContext)
  if (!held) throw new Error('useTransferOutcomes() is only for what is beneath an AdminProvider.')
  return held
}
