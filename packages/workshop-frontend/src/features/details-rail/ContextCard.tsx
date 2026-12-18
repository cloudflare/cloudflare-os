import { Meter } from '@cloudflare/kumo'
import type { AiChatMetadata } from '@gadgets/workshop-shared/api'
import RailCard from './RailCard'
import { RailFact } from './RailRow'

const COMPACT = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 })
const FULL = new Intl.NumberFormat()

/** Four places, as the composer's footer shows a chat's cost: a cheap chat costs fractions of a cent. */
const formatCost = (cost: number) => `$${cost.toFixed(4)}`

/**
 * The shown chat's context: its last prompt against the budget its model leaves (a thin meter),
 * the prompt tokens it has sent so far with how many the provider read from and wrote to its
 * cache, and its cost. Nothing is drawn until the chat has a measurement.
 */
const ContextCard = ({ chat }: {
  chat: Pick<AiChatMetadata, 'totalTokens' | 'contextBudget' | 'promptTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'totalCost'>
}) => {
  const { totalTokens, contextBudget, promptTokens, cacheReadTokens, cacheWriteTokens, totalCost } = chat
  if (totalTokens === undefined && promptTokens === undefined && totalCost === undefined) return null
  return (
    <RailCard id="context" label="Context" defaultCollapsed>
      {totalTokens !== undefined && (contextBudget ? (
        <div
          title={`${FULL.format(totalTokens)} of ${FULL.format(contextBudget.tokens)} tokens on ${contextBudget.model}; the chat is compacted as it nears the budget`}
          className="px-1.5 pt-1 pb-1.5"
        >
          <Meter
            label="Last prompt"
            value={totalTokens}
            max={contextBudget.tokens}
            customValue={`${COMPACT.format(totalTokens)} / ${COMPACT.format(contextBudget.tokens)}`}
            className="text-[12px] [&_*]:text-[12px]"
            trackClassName="h-1"
          />
        </div>
      ) : (
        <RailFact title="Context" trailing={`${FULL.format(totalTokens)} tokens`} />
      ))}
      {promptTokens !== undefined && (
        <RailFact
          title="Prompt tokens"
          tooltip={`${FULL.format(promptTokens)} prompt tokens sent so far, ${FULL.format(cacheReadTokens ?? 0)} read from the provider's cache and ${FULL.format(cacheWriteTokens ?? 0)} written to it`}
          trailing={COMPACT.format(promptTokens)}
        />
      )}
      {(cacheReadTokens !== undefined || cacheWriteTokens !== undefined) && (
        <RailFact
          title="Cache read · write"
          trailing={`${COMPACT.format(cacheReadTokens ?? 0)} · ${COMPACT.format(cacheWriteTokens ?? 0)}`}
        />
      )}
      {totalCost !== undefined && <RailFact title="Cost" trailing={formatCost(totalCost)} />}
    </RailCard>
  )
}

export default ContextCard
