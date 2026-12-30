import { Badge } from '@cloudflare/kumo'
import type { AdminAuditKind } from '@gadgets/workshop-shared/api'

/** What the Audit tab's filter calls each kind of record. A grant record is a step of a content
 * grant or of an ownership transfer, which the log's rows tell apart and the server's filter
 * does not. */
export const KIND_NAMES: Record<AdminAuditKind, string> = {
  workspace: 'Workspace access',
  user: 'User access',
  write: 'Workspace write',
  grant: 'Grants and transfers',
  setting: 'Setting change',
}

const VARIANTS = {
  workspace: 'neutral', user: 'neutral', write: 'orange', grant: 'orange', setting: 'outline',
} as const

/** A record's kind, as a badge: only a write's and a grant step's are colored, so they stand
 * out. */
export const KindBadge = ({ kind }: { kind: AdminAuditKind }) => (
  // A row's grant record is a content grant's: a transfer's is named by the row itself.
  <Badge variant={VARIANTS[kind]}>{kind === 'grant' ? 'Content grant' : KIND_NAMES[kind]}</Badge>
)
