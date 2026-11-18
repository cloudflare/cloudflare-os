import { useRef } from 'react'
import { Button, Select } from '@cloudflare/kumo'
import { X } from '@phosphor-icons/react'
import {
  FEEDBACK_REPORT_PRIORITIES,
  FEEDBACK_REPORT_STATUSES,
  type FeedbackReportPriority,
  type FeedbackReportStatus,
} from '@gadgets/workshop-shared/api'
import {
  ADMIN_FEEDBACK_STATUS_NAMES,
  FEEDBACK_PRIORITY_NAMES,
  NO_PRIORITY,
  PRIORITY_CHOICE_NAMES,
} from '../feedback-reports/feedbackLabels'
import { isFiltered, type ReportFilter } from './reportFilter'

const ANY = 'any'
type StatusChoice = FeedbackReportStatus | typeof ANY
type PriorityChoice = FeedbackReportPriority | typeof ANY

/**
 * The Reports tab's filters. The status and the priority are chosen, and apply at once. The
 * reporter and the workspace are set from a report's row in the list, and each shows as a chip
 * that removes it: the reporter's is named `reporterName`.
 */
export const ReportFilters = ({ filter, reporterName, onFilterChange }: {
  filter: ReportFilter
  /** What to call the reporter filtered by: their name, or their id when no name is known. */
  reporterName: string | undefined
  onFilterChange: (filter: ReportFilter) => void
}) => {
  // Kumo's Select hands out no ref to its trigger, so it is found through this wrapper: a chip and
  // Clear filters remove themselves, and give focus to the status filter rather than drop it.
  const statusField = useRef<HTMLDivElement>(null)
  const focusStatus = () => statusField.current?.querySelector<HTMLElement>('[role="combobox"]')?.focus()

  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2" role="search" aria-label="Filter feedback reports">
        <div ref={statusField}>
          <Select<StatusChoice>
            label="Status"
            className="w-full"
            value={filter.status ?? ANY}
            onValueChange={(status) => {
              if (status === null) return
              onFilterChange({ ...filter, status: status === ANY ? undefined : status })
            }}
            renderValue={(status) => status === ANY ? 'Any status' : ADMIN_FEEDBACK_STATUS_NAMES[status]}
          >
            <Select.Option value={ANY}>Any status</Select.Option>
            {FEEDBACK_REPORT_STATUSES.map((status) => (
              <Select.Option key={status} value={status}>{ADMIN_FEEDBACK_STATUS_NAMES[status]}</Select.Option>
            ))}
          </Select>
        </div>
        <Select<PriorityChoice>
          label="Priority"
          className="w-full"
          value={filter.unprioritized ? NO_PRIORITY : filter.priority ?? ANY}
          onValueChange={(priority) => {
            if (priority === null) return
            onFilterChange({
              ...filter,
              priority: priority === ANY || priority === NO_PRIORITY ? undefined : priority,
              unprioritized: priority === NO_PRIORITY ? true : undefined,
            })
          }}
          renderValue={(priority) => priority === ANY ? 'Any priority' : PRIORITY_CHOICE_NAMES[priority]}
        >
          <Select.Option value={ANY}>Any priority</Select.Option>
          <Select.Option value={NO_PRIORITY}>{PRIORITY_CHOICE_NAMES[NO_PRIORITY]}</Select.Option>
          {FEEDBACK_REPORT_PRIORITIES.map((priority) => (
            <Select.Option key={priority} value={priority}>{FEEDBACK_PRIORITY_NAMES[priority]}</Select.Option>
          ))}
        </Select>
      </div>
      {isFiltered(filter) && (
        <div className="flex flex-wrap items-center gap-2">
          {filter.reporter !== undefined && (
            <Button
              variant="secondary"
              size="sm"
              icon={X}
              data-filter-chip="reporter"
              aria-label={`Show every reporter, not only ${reporterName ?? filter.reporter}`}
              onClick={() => {
                onFilterChange({ ...filter, reporter: undefined })
                focusStatus()
              }}
            >
              <span className="max-w-64 truncate">Reporter: {reporterName ?? filter.reporter}</span>
            </Button>
          )}
          {filter.workspace !== undefined && (
            <Button
              variant="secondary"
              size="sm"
              icon={X}
              data-filter-chip="workspace"
              aria-label={`Show every workspace, not only ${filter.workspace}`}
              onClick={() => {
                onFilterChange({ ...filter, workspace: undefined })
                focusStatus()
              }}
            >
              <span className="max-w-64 truncate">Workspace: {filter.workspace}</span>
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            icon={X}
            onClick={() => {
              onFilterChange({})
              focusStatus()
            }}
          >
            Clear filters
          </Button>
        </div>
      )}
    </div>
  )
}
