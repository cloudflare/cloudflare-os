import { useState } from 'react'
import { useKumoToastManager } from '@cloudflare/kumo'
import { Lightning } from '@phosphor-icons/react'
import type { RpcStub } from 'capnweb'
import type { BoundHookInfo, Overseer, WorkpieceId } from '@gadgets/workshop-shared/api'
import { HookToggle, hookToggleFailureToast } from '../../components/HookToggle'
import RailCard from './RailCard'
import RailRow from './RailRow'

/**
 * Every hook bound in the project (`Overseer.listHooks()`), with the gadget it wakes and a switch
 * that enables or disables it. A row opens the gadget.
 */
const HooksCard = ({ overseer, hooks, gadgetTitleOf, onOpenGadget, onChanged }: {
  overseer: RpcStub<Overseer>
  hooks: readonly BoundHookInfo[]
  gadgetTitleOf: (id: WorkpieceId) => string | undefined
  onOpenGadget: (id: WorkpieceId) => void
  /** A hook was enabled or disabled, so the list is to be read again. */
  onChanged: () => void
}) => {
  const toasts = useKumoToastManager()
  // What a switch was set to, while the change is in flight.
  const [setting, setSetting] = useState<ReadonlyMap<number, boolean>>(new Map())

  const toggle = async (hook: BoundHookInfo, enabled: boolean) => {
    setSetting(previous => new Map(previous).set(hook.id, enabled))
    try {
      if (enabled) await overseer.enableHook(hook.id)
      else await overseer.disableHook(hook.id)
      onChanged()
    } catch (err) {
      console.error('Failed to toggle hook:', err)
      toasts.add(hookToggleFailureToast(enabled, err))
    } finally {
      setSetting(previous => {
        const next = new Map(previous)
        next.delete(hook.id)
        return next
      })
    }
  }

  if (hooks.length === 0) return null
  return (
    <RailCard id="hooks" label="Hooks" count={hooks.length} defaultCollapsed>
      {hooks.map(hook => {
        const gadgetTitle = gadgetTitleOf(hook.gadgetId)
        const enabled = setting.get(hook.id) ?? hook.enabled
        return (
          <RailRow
            key={hook.id}
            title={hook.description.title}
            tooltip={[
              hook.description.title,
              hook.resourceTitle && `From ${hook.resourceTitle}${hook.vendorId ? ` (${hook.vendorId})` : ''}`,
              gadgetTitle && `Wakes ${gadgetTitle}`,
              enabled ? 'Enabled' : 'Disabled',
            ].filter(Boolean).join('\n')}
            onClick={() => onOpenGadget(hook.gadgetId)}
            leading={<Lightning size={13} weight={enabled ? 'fill' : 'regular'} />}
            trailing={gadgetTitle && <span className="font-sans">{gadgetTitle}</span>}
            control={(
              <HookToggle
                hookTitle={hook.description.title}
                enabled={enabled}
                pending={setting.has(hook.id)}
                onToggle={next => void toggle(hook, next)}
              />
            )}
          />
        )
      })}
    </RailCard>
  )
}

export default HooksCard
