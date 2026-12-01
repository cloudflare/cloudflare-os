import { useEffect, useState } from 'react'
import { Link, useRouterState } from '@tanstack/react-router'
import { Desktop, Moon, Plug, Sun } from '@phosphor-icons/react'
import { Tooltip } from '@cloudflare/kumo'
import UserMenu from '../UserMenu'
import { useTheme } from '../../ThemeContext'
import type { ThemeMode } from '../../theme'
import { useAuthenticatedApi } from '../../AuthContext'
import { AccountsSubscriberAdapter, type AccountEvent } from '../../accountsSubscriber'
import { logRpcFailure } from '../../rpcErrors'

const THEME_SEQUENCE: ThemeMode[] = ['system', 'light', 'dark']

function nextThemeMode(mode: ThemeMode): ThemeMode {
  return THEME_SEQUENCE[(THEME_SEQUENCE.indexOf(mode) + 1) % THEME_SEQUENCE.length]
}

function ThemeModeButton() {
  const { themeMode, resolvedThemeMode, setThemeMode } = useTheme()
  const label = themeMode === 'system'
    ? `Theme: system (${resolvedThemeMode})`
    : `Theme: ${themeMode}`
  const nextMode = nextThemeMode(themeMode)

  return (
    <Tooltip
      content={`${label}. Switch to ${nextMode}.`}
      render={(
        <button
          type="button"
          aria-label={`${label}. Switch to ${nextMode}.`}
          onClick={() => setThemeMode(nextMode)}
          className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-kumo-inactive transition-colors hover:bg-kumo-tint hover:text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring focus-visible:ring-offset-2 focus-visible:ring-offset-kumo-elevated"
        >
          {themeMode === 'system' ? (
            <Desktop size={15} />
          ) : themeMode === 'dark' ? (
            <Moon size={15} />
          ) : (
            <Sun size={15} />
          )}
        </button>
      )}
    />
  )
}

const formatExpiredNames = (accounts: AccountEvent[]): string => {
  const maxShown = 3
  const names = accounts.slice(0, maxShown).map((a) =>
    a.vendor.displayName || a.description.displayName || a.description.uniqueName || a.vendorId,
  )
  const extra = accounts.length - names.length
  return extra > 0 ? `${names.join(', ')} +${extra} more` : names.join(', ')
}

// Bottom strip on the sidebar: tiny iconography for connections, theme, and the user menu. Mirrors
// the very low-chrome bottom row in the reference design and surfaces Profile / Providers / Admin
// from the user-menu dropdown rather than duplicating them as separate icons.
function StripLink({
  to,
  label,
  tooltip,
  badgeDot = false,
  children,
}: {
  to: '/gatekeepers'
  label: string
  tooltip?: React.ReactNode
  badgeDot?: boolean
  children: React.ReactNode
}) {
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const active = pathname === to
  return (
    <Tooltip content={tooltip ?? label}>
      <Link
        to={to}
        aria-label={label}
        className={[
          'relative flex h-8 w-8 items-center justify-center rounded-md transition-colors',
          active
            ? 'bg-kumo-fill text-kumo-brand'
            : 'text-kumo-inactive hover:bg-kumo-tint hover:text-kumo-default',
        ].join(' ')}
      >
        {children}
        {badgeDot && (
          <span
            aria-hidden="true"
            className="absolute right-1 top-1 h-2 w-2 rounded-full bg-kumo-danger ring-2 ring-kumo-elevated"
          />
        )}
      </Link>
    </Tooltip>
  )
}

export default function SidebarUtilityStrip({ collapsed = false }: { collapsed?: boolean }) {
  const { authenticatedApi } = useAuthenticatedApi()
  const [expiredAccounts, setExpiredAccounts] = useState<AccountEvent[]>([])

  useEffect(() => {
    let cancelled = false
    const accountMap = new Map<number, AccountEvent>()
    const subscriber = new AccountsSubscriberAdapter({
      add(event) {
        if (cancelled) return
        accountMap.set(event.id, event)
        setExpiredAccounts(Array.from(accountMap.values()))
      },
      remove(id) {
        if (!accountMap.delete(id) || cancelled) return
        setExpiredAccounts(Array.from(accountMap.values()))
      },
    })
    const subscription = authenticatedApi.subscribeConnectedAccounts(subscriber, { expiredOnly: true })
    subscription.catch((err) => {
      if (!cancelled) logRpcFailure('Failed to subscribe to expired accounts:', err)
    })
    return () => {
      cancelled = true
      subscription[Symbol.dispose]()
    }
  }, [authenticatedApi])
  const expiredCount = expiredAccounts.length
  const expiredSummary = expiredCount === 1
    ? '1 connection needs reconnection'
    : `${expiredCount} connections need reconnection`
  const gatekeepersLabel = expiredCount > 0 ? `Gatekeepers (${expiredSummary})` : 'Gatekeepers'
  const gatekeepersTooltip = expiredCount > 0 ? (
    <div className="max-w-[220px]">
      <div className="font-medium">{expiredSummary}</div>
      <div className="mt-0.5 text-[11px] opacity-80">{formatExpiredNames(expiredAccounts)}</div>
    </div>
  ) : 'Gatekeepers'

  return (
    <div
      className={[
        // shrink-0 + solid base so the strip is visually pinned above the scrolling rail body
        // and content can't bleed through it. Flat treatment — no top shadow.
        'shrink-0 flex items-center gap-1 border-t border-kumo-line bg-kumo-elevated px-3 py-2',
        collapsed ? 'flex-col justify-center gap-2 px-1.5' : '',
      ].join(' ')}
    >
      <StripLink
        to="/gatekeepers"
        label={gatekeepersLabel}
        tooltip={gatekeepersTooltip}
        badgeDot={expiredCount > 0}
      >
        <Plug size={15} />
      </StripLink>
      <div className={collapsed ? 'flex flex-col items-center gap-2' : 'ml-auto flex items-center gap-1'}>
        <ThemeModeButton />
        <UserMenu />
      </div>
    </div>
  )
}
