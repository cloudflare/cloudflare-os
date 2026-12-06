/* eslint-disable react/react-in-jsx-scope */
// What a thread says of an entry an agent made through the admin connection, to admins and to the
// reporter.

import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { FeedbackReport, FeedbackReportEntry } from '@gadgets/workshop-shared/api'
import { FeedbackThread } from './FeedbackThread'

const report = {
  id: 'r-1', text: 'The chart is blank.', status: 'answered', filedAt: new Date(0),
  reporter: { id: 'rita', name: 'Rita' }, context: {}, images: [],
} as unknown as FeedbackReport

const entry = (change: Partial<FeedbackReportEntry>): FeedbackReportEntry => ({
  id: crypto.randomUUID(), at: new Date(0), author: { id: 'grace', name: 'Grace' },
  visibility: 'public', via: 'gatekeeper', text: 'Which browser?', ...change,
})

// The thread's words alone, to compare with what is read: the pieces between its tags.
const text = (entries: FeedbackReportEntry[], forAdmins: boolean) =>
  renderToStaticMarkup(<FeedbackThread report={report} entries={entries} readImage={async () => new ReadableStream()} forAdmins={forAdmins} />)
    .split(/<[^>]+>/).join('')

it('names an agent’s entry and its change of status as the agent’s, with its workspace for admins', () => {
  const entries = [
    entry({ agent: { workspaceId: 'ws-triage' } }),
    entry({ text: '', status: 'answered', agent: { workspaceId: 'ws-triage' } }),
    entry({ via: 'api', text: 'A person’s reply.' }),
  ]
  const admins = text(entries, true)
  expect(admins).toContain('Agent, for GraceAdmin')
  expect(admins).toContain('Agent, for Grace, set the status to Answered')
  expect(admins).toContain('from workspace ws-triage')
  expect(admins).toContain('GraceAdmin')
  expect(admins.match(/from workspace/g)).toHaveLength(2)
})

it('shows the reporter the agent’s entry as the agent’s, and nothing of where it came from', () => {
  const reporter = text([entry({ agent: { workspaceId: 'ws-triage' } })], false)
  expect(reporter).toContain('Agent, for Grace')
  expect(reporter).not.toContain('ws-triage')
})
