import type { ActionLogEntry, BlueprintOutput, GatekeeperVendorInfo } from '@gadgets/workshop-shared/api'
import { EXAMPLE_AGENT_SPAWNERS, EXAMPLE_GADGETS } from '@/automations/exampleAgents'
import { HELLO_PDF_TEXT, ROUNDING, ROUNDING_PDF, SMILEY, SMILEY_PNG } from './binaryFiles'
import { PLANS_ANSWER, SPENDING_ANSWER, SPENDING_FILE, SPENDING_JSON, SPENDING_OID } from './liveViews'
import { agentRuns, team } from './teamScenario'
import { BUDGET_XLSX, Q2_REVIEW_PDF, Q3_PLAN_DOCX, ROADMAP_PPTX } from './officeFiles'
import {
  action,
  AGENT,
  agent,
  agentCallback,
  bindHook,
  call,
  changes,
  compactCommand,
  connectionRequest,
  error,
  FAST_AGENT,
  history,
  merge,
  observation,
  say,
  slashCommand,
  streamReasoning,
  streamText,
  streamTool,
  turn,
  useGadget,
  user,
  VIEWER,
  webFetchRequest,
  when,
  type MessageSource,
  type Scenario,
  type ScriptStep,
} from './scenario'

const DOCUMENT: BlueprintOutput = { id: 'document', noun: 'Document', plural: 'Documents', icon: 'fileText' }

const plain: Scenario = {
  id: 'plain',
  title: 'Scheduled gadgets',
  description: 'A question, then an answer that is thought about and written before it appears. Open the status beside the mascot to watch. Send a message to get a second answer.',
  history: history([user('How do scheduled gadgets work? Keep it short.')]),
  script: [
    ...turn(
      say(agent({
        reasoning:
          'The user wants a short explanation. Cover the trigger, what runs, and where the output goes. ' +
          'A list reads faster than a paragraph here.',
        text:
          'A scheduled gadget runs on a timer instead of waiting for you to open it:\n\n' +
          '1. **A schedule** (for example every weekday at 9:00) wakes the gadget.\n' +
          '2. **Its code runs** with the same connections it has when you use it yourself.\n' +
          '3. **Anything it wants to change** outside the workspace still goes through approval.\n\n' +
          'You can pause a schedule at any time from the gadget’s hooks.',
      })),
    ),
    ...when('onSend', turn(
      say(agent({
        reasoning: 'A follow-up. Answer it directly.',
        text: 'Yes. Each run is listed with its time and result, and a failed run keeps its error so you can see why.',
      })),
    )),
  ],
}

const wholeReply: Scenario = {
  id: 'whole-reply',
  title: 'A reply that lands whole',
  description: 'The answer arrives in one piece, with none of it streamed first, as some models send it. Send a message to get another.',
  history: history([user('hi')]),
  script: [
    ...turn({ message: agent({ text: 'Hi! What can I help you with today?' }), delay: 1500 }),
    ...when('onSend', turn({ message: agent({ text: 'Hi again! Looks like you’ve said hi a few times. When you’re ready, just tell me what you need.' }), delay: 1500 })),
  ],
}

const liveView: Scenario = {
  id: 'live-view',
  title: 'Hosting plans',
  description:
    'An answer with a live view in it. While the reply is drafted, the status beside the mascot names the view; once ' +
    'written, it runs in place. Choose a plan in it, then Send under it to answer.',
  history: history([user('Which hosting plan fits a team of 12?')]),
  script: [
    ...turn(say(agent({ reasoning: 'Three plans. Show them side by side so the choice is one click.', text: PLANS_ANSWER }))),
    ...when('onSend', turn(say(agent({ text: 'Done. The workspace is on **Team** now, with room for 25 people.' })))),
  ],
}

const spendingRun = call(
  'executeCode',
  { code: 'const months = await env.EXPENSES.rpc.monthlyTotals()\nconst total = months.reduce((sum, [, amount]) => sum + amount, 0)\nawait env.OUTPUTS.writeBytes("spending.json", new TextEncoder().encode(JSON.stringify({ total, months })))\n' },
  { output: '' },
)

const dataView: Scenario = {
  id: 'data-view',
  title: 'Spending this year',
  description:
    'An answer whose live view reads a data file. The agent works the figures out with code and writes them to a ' +
    'file; its reply pins the file, and the view in it reads it (embeds.json) rather than having the figures ' +
    'written into it. The reply also links the file, to download. Choose a month in the view, then Send.',
  blobs: { [SPENDING_OID]: SPENDING_JSON },
  history: history([user('How has our spending changed this year?')]),
  script: [
    ...turn(
      streamTool(spendingRun),
      { message: agent({ reasoning: 'Six months of totals: write them to a file and draw them from it.', toolCalls: [spendingRun] }), delay: 300 },
      say(agent({ text: SPENDING_ANSWER, embeds: { [SPENDING_FILE]: SPENDING_OID } })),
    ),
    ...when('onSend', turn(say(agent({ text: 'Most of June went on the new region: $9,400 of compute and $3,100 of egress.' })))),
  ],
}

/** Has the first of `steps` wait `delay` milliseconds. */
const after = (delay: number, [first, ...rest]: ScriptStep[]): ScriptStep[] => {
  if (!first) return []
  const { on: _on, ...effect } = first
  return [{ ...effect, delay } as ScriptStep, ...rest]
}

const read = (filename: string) => call('readFile', { workpiece: 'DASHBOARD', filename })
const reads = [read('src/worker.ts'), read('src/chart.tsx'), read('package.json')]
const edit = call('editFile', {
  workpiece: 'DASHBOARD',
  filename: 'src/chart.tsx',
  textToReplace: 'const WEEKS = 4',
  replacement: 'const WEEKS = 12',
})
const write = call('writeFile', {
  workpiece: 'DASHBOARD',
  filename: 'src/trend.ts',
  content: 'export const trend = (points: number[]) =>\n  points.map((point, index) => point - (points[index - 1] ?? point))\n',
})
const runCode = 'const tickets = await env.JIRA.search("project = PLAT AND created >= -12w")\nconsole.log(tickets.length, "tickets in 12 weeks")\n'
const runOutput = '148 tickets in 12 weeks\n'
const run = call('executeCode', { code: runCode }, { output: runOutput })
const failedEdit = call(
  'editFile',
  { workpiece: 'DASHBOARD', filename: 'src/worker.ts', textToReplace: 'limit: 50', replacement: 'limit: 200' },
  { error: 'The text to replace was not found in src/worker.ts.' },
)
const search = call('grep', { workpiece: 'DASHBOARD', pattern: 'limit:', path: 'src' }, { output: 'src/worker.ts:18:    maxResults: 50,\n' })

// Long enough, streamed slowly, to open the steps while the first of them is still being thought.
const toolRunPlan =
  'The user wants the tickets chart to show twelve weeks instead of four. The window is probably a constant ' +
  'somewhere in the chart component, but the worker that fetches the tickets may also cap how far back it ' +
  'looks, or how many it returns per page, and twelve weeks could be several times as many tickets as four. ' +
  'If the worker pages through results, raising the window alone might silently drop the oldest weeks. So: ' +
  'read the worker and the chart first, check package.json for the Jira client version in case its search ' +
  'API changed, then change the window and, if needed, the cap, and run a query to confirm the count looks right.'
const toolRunOpening = agent({ text: 'I’ll read the chart code first.', reasoning: toolRunPlan })

const toolRunThought =
  'The search found `maxResults: 50` in the worker, not `limit`, which is why the edit failed. Fifty per page ' +
  'is fine as long as the worker pages: it does, it follows `nextPageToken` until there is none, so 148 tickets ' +
  'come back in three pages. Raising it would only make each request heavier for no gain, and the count from ' +
  'the query matches what the chart will show. Nothing else depends on the four-week window: the trend ' +
  'helper works on whatever points it is given. Say what changed, and why the worker was left alone.'
const toolRunReply = agent({
  text:
    'The chart now covers **12 weeks** (148 tickets). One edit to `src/worker.ts` failed because the ' +
    'limit is named `maxResults` there; I left it alone since 50 per page is enough.',
  reasoning: toolRunThought,
})

const toolRun: Scenario = {
  id: 'tool-run',
  title: 'Jira dashboard',
  description: 'A wait before anything happens, a long first thought, reads, edits, code with output, a failing tool and a long thought before the reply. The status beside the mascot says what is happening and opens to the steps; none of it stays in the conversation.',
  history: history([user('Show twelve weeks of tickets on the chart instead of four.')]),
  script: turn(
    // Nothing for a while, as when the model is slow to answer: the steps, opened, say they wait for the agent.
    after(3000, streamReasoning(toolRunPlan, 160)),
    streamText(toolRunOpening.message),
    { message: toolRunOpening, delay: 300 },
    reads.flatMap((toolCall) => streamTool(toolCall)),
    { message: agent({ toolCalls: reads }), delay: 300 },
    streamReasoning('The window is a constant in chart.tsx. The worker also caps results, so check that as well.'),
    streamTool(edit),
    streamTool(write),
    {
      message: agent({
        reasoning: 'The window is a constant in chart.tsx. The worker also caps results, so check that as well.',
        toolCalls: [edit, write],
      }),
      delay: 300,
    },
    streamTool(run),
    { message: agent({ toolCalls: [run] }), delay: 400 },
    streamTool(failedEdit),
    { message: agent({ toolCalls: [failedEdit] }), delay: 300 },
    streamTool(search),
    { message: agent({ toolCalls: [search] }), delay: 300 },
    streamReasoning(toolRunThought, 140),
    // Written slowly, a few words at a time, for long enough that the status saying so can be seen.
    streamText(toolRunReply.message, 240),
    { message: toolRunReply, delay: 300 },
  ),
}

const LABEL_KIND = { tag: 'jira.label', label: 'Label an issue' }
const createTicket = call('executeCode', { code: 'await env.JIRA.createIssue({ project: "PLAT", summary: "Chart shows 4 weeks" })\n' }, { output: 'Queued for approval.\n' })
const postToSlack = call('executeCode', { code: 'await env.SLACK.post("#platform", "Filed PLAT-212: the tickets chart shows 4 weeks instead of 12.")\n' }, { output: 'Queued for approval.\n' })
const labelTicket = call('executeCode', { code: 'await env.JIRA.addLabel("PLAT-212", "dashboard")\n' }, { output: 'Queued for approval.\n' })

const approval: Scenario = {
  id: 'approval',
  title: 'File a ticket',
  description:
    'Approve the ticket and the agent continues. Choose “Always approve” on the label and the next one is approved by ' +
    'your rule. The Slack post does not hold the agent up: its card stays where it was made while the agent keeps ' +
    'writing, and the question under the answer asks about it.',
  history: history([user('File a ticket for the chart bug and tell the team.')]),
  script: [
    ...turn(
      say(agent({ text: 'I’ll file it in the Platform project.' })),
      streamTool(createTicket),
      { message: agent({ toolCalls: [createTicket] }), delay: 300 },
      {
        message: action({
          title: 'Create issue in PLAT',
          description: 'Creates a new **Bug** in the Platform project.',
          awaitDecision: true,
          fields: [
            { label: 'Project', kind: 'inline', value: 'PLAT' },
            { label: 'Summary', kind: 'inline', value: 'Chart shows 4 weeks' },
            { label: 'Description', kind: 'text', syntax: 'markdown', value: 'The tickets chart only covers **four weeks**.\n\nExpected: twelve.' },
            { label: 'Labels', kind: 'list', items: ['dashboard', 'bug'] },
          ],
        }),
        delay: 200,
      },
    ),
    ...when('onApprove', turn(
      say(agent({ text: 'Filed as **PLAT-212**. I’ll label it so it shows on the board.' })),
      streamTool(labelTicket),
      { message: agent({ toolCalls: [labelTicket] }), delay: 300 },
      {
        message: action({
          title: 'Add label “dashboard” to PLAT-212',
          kind: LABEL_KIND,
          awaitDecision: true,
          fields: [{ label: 'Label', kind: 'inline', value: 'dashboard' }],
        }),
        delay: 200,
      },
    )),
    ...when('onApprove', turn(
      {
        message: action({
          title: 'Add label “bug” to PLAT-212',
          kind: LABEL_KIND,
          fields: [{ label: 'Label', kind: 'inline', value: 'bug' }],
        }),
        delay: 600,
      },
      say(agent({ text: 'Labelled. I’ll also tell #platform.' })),
      streamTool(postToSlack),
      { message: agent({ toolCalls: [postToSlack] }), delay: 300 },
      // Not `awaitDecision`: the gatekeeper simulates the post, so the agent carries on while it waits.
      {
        message: action({
          title: 'Post to #platform',
          description: 'Sends one message to the channel.',
          incomplete: true,
          resource: { title: 'Slack · #platform', url: 'https://example.slack.com/archives/C0PLATFORM' },
          fields: [
            { label: 'Text', kind: 'text', value: 'Filed PLAT-212: the tickets chart shows 4 weeks instead of 12.' },
            { label: 'Options', kind: 'json', value: '{\n  "unfurl_links": false\n}' },
          ],
        }),
        delay: 200,
      },
      say(agent({
        reasoning: 'The post is queued. Summarise what was done while it waits, so the answer is complete either way.',
        text:
          'The post is waiting for your approval. In the meantime, here is where things stand:\n\n' +
          '1. **PLAT-212** is filed in the Platform project as a bug, with the expected twelve-week window in its description.\n' +
          '2. It carries the `dashboard` and `bug` labels, so it shows up on the board’s dashboard swimlane and in the weekly bug triage.\n' +
          '3. Nobody is assigned yet. The board assigns from triage on Mondays, which is usually soon enough for a chart fix.\n\n' +
          'If you approve the post, the channel gets one short message linking the ticket. If you deny it, nothing is sent and ' +
          'the ticket still stands on its own. Either way there is nothing more for me to do here unless you want the fix itself.',
      })),
    )),
  ],
}

const restrictedApproval: Scenario = {
  ...approval,
  id: 'approval-restricted',
  title: 'File a ticket (restricted)',
  description: 'The approval scenario in a workspace that has read sensitive data: requests show in full, with no standing approvals.',
  restricted: true,
}

const watch = call('executeCode', { code: 'const board = await env.JIRA.board("PLAT")\nreturn board.issues.filter((issue) => issue.isNew)\n' }, { output: '3 new issues\n' })
const checkHook = call('executeCode', { code: 'return (await env.JIRA.board("PLAT")).issues.filter(OnNewIssue.matches).length\n' }, { output: '3\n' })
const hook = call('setBindingHook', { bindingName: 'JIRA', entrypoint: 'OnNewIssue' })

const observationHook: Scenario = {
  id: 'observation-hook',
  title: 'Watch the board',
  description: 'What the agent read is a step of its work. The hook it sets up stays under the answer while the agent keeps working and writing; toggle it.',
  history: history([user('Watch the Platform board and summarise new tickets for me.')]),
  script: turn(
    streamTool(watch),
    { message: agent({ toolCalls: [watch] }), delay: 300 },
    {
      message: observation({
        title: 'Platform board',
        description: 'Read the board’s columns and the issues in each.',
        fields: [{ label: 'Board', kind: 'inline', value: 'PLAT' }],
      }),
      delay: 200,
    },
    {
      message: observation({
        title: 'PLAT-212, PLAT-213, PLAT-214',
        description: 'Read three issues, including their descriptions and comments.',
        fields: [{ label: 'Issues', kind: 'list', items: ['PLAT-212', 'PLAT-213', 'PLAT-214'] }],
      }),
      delay: 200,
    },
    say(agent({ text: 'Three tickets are new this week. I’ll have Jira tell me when another arrives.' })),
    streamTool(hook),
    { message: agent({ toolCalls: [hook] }), delay: 300 },
    {
      message: bindHook({ title: 'New issue in PLAT', description: 'Runs `OnNewIssue` when a ticket is created on the board.' }),
      delay: 200,
    },
    // The hook exists from here on. Everything below is written after it, and it stays beneath it all.
    say(agent({ text: 'The hook is in place. Let me check that it would have caught this week’s tickets.' })),
    streamTool(checkHook),
    { message: agent({ toolCalls: [checkHook] }), delay: 300 },
    say(agent({
      reasoning: 'All three match the filter. Explain what the hook does and list this week’s tickets.',
      text:
        'It would have. From now on each new ticket gets a one-line summary here, as soon as it is created.\n\n' +
        '**This week’s tickets**\n\n' +
        '- **PLAT-212** Chart shows 4 weeks. The tickets chart covers four weeks where twelve are expected.\n' +
        '- **PLAT-213** Login loop on Safari. Signing in redirects back to the sign-in page when third-party cookies are blocked.\n' +
        '- **PLAT-214** Export times out. CSV exports of boards with more than a few thousand issues never finish.\n\n' +
        '**How the hook behaves**\n\n' +
        'Jira calls it once per new issue on the Platform board. Edits, comments and moves between columns do not trigger it, ' +
        'so you will not get a summary every time someone drags a card. If several tickets arrive at once you get one summary ' +
        'for each, in the order they were created.\n\n' +
        'You can switch the hook off below whenever the board gets noisy, and back on again later; nothing is lost in between ' +
        'except the summaries for tickets created while it was off.',
    })),
  ),
}

const listResources = call('listConnectableResources', { vendorId: 'clickhouse' }, { output: 'ClickHouse cluster: https://:host/:database\n' })
const requestClickHouse = call('requestConnection', { vendorId: 'clickhouse', reason: 'Read error rates.', bindingName: 'ERRORS' }, { output: 'Requested.' })
const query = call('executeCode', { code: 'return env.ERRORS.query("SELECT day, rate FROM error_rates WHERE day > today() - 7")\n' }, { output: '7 rows\n' })

const connection: Scenario = {
  id: 'connection-request',
  title: 'Error rates',
  description: 'Set up the first request and the agent continues with it. Deny the second: the turn stays ended.',
  history: history([user('Pull last week’s error rates from ClickHouse and chart them.')]),
  script: [
    ...turn(
      say(agent({ text: 'I don’t have access to ClickHouse yet.' })),
      streamTool(listResources),
      streamTool(requestClickHouse),
      { message: agent({ toolCalls: [listResources, requestClickHouse] }), delay: 300 },
      {
        message: connectionRequest({
          vendorName: 'ClickHouse',
          resourceTitle: 'ClickHouse cluster',
          resourceUrl: 'https://analytics.example.com/errors',
          reason: 'To read last week’s error rates from the errors database.',
          bindingName: 'ERRORS',
        }),
        delay: 200,
      },
    ),
    ...when('onAcceptConnection', turn(
      streamTool(query),
      { message: agent({ toolCalls: [query] }), delay: 300 },
      say(agent({ text: 'Error rates peaked on Tuesday at 2.1%. To put deploys on the same chart I’d need Grafana too.' })),
      {
        message: connectionRequest({
          vendorName: 'Grafana',
          resourceTitle: 'Grafana dashboard',
          reason: 'To overlay deploy markers on the error-rate chart.',
          bindingName: 'DEPLOYS',
        }),
        delay: 300,
      },
    )),
  ],
}

const createDoc = call('createGadget', { title: 'Q3 platform review', bindingName: 'REVIEW', blueprintId: 'workspace-docs' }, { output: { gadgetId: 41, changeId: 1 } })
const writeDoc = call('writeFile', {
  workpiece: 'REVIEW',
  filename: 'content.md',
  content: '# Q3 platform review\n\n## Highlights\n\n- Ticket volume down 12%\n- Median time to close: 3.2 days\n',
})


const Q3_NOTES = new TextEncoder().encode('# Q3 notes\n\n- Ticket volume **down 12%**\n- Median time to close: 3.2 days\n\n> Keep the dashboard on the agenda.\n')

// Sent with the request, so there is more than the document to open beside the chat. Only the
// image comes with its bytes; the others are fetched when opened, as from a server.
const REVIEW_FILES = [
  {
    id: 'tickets-by-week',
    name: 'tickets-by-week.svg',
    mimeType: 'image/svg+xml',
    size: 148,
    content: new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#888"/><path d="M1 6 3 4 5 5 7 2" fill="none" stroke="#fff"/></svg>',
    ),
  },
  { id: 'q2-review', name: 'Q2 platform review.pdf', mimeType: 'application/pdf', size: Q2_REVIEW_PDF.length },
  { id: 'q3-notes', name: 'Q3 notes.md', mimeType: 'text/markdown', size: Q3_NOTES.length },
  { id: 'q3-plan', name: 'Q3 plan.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 0 },
  { id: 'roadmap', name: 'Roadmap.pptx', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', size: 0 },
  { id: 'budget', name: 'Budget.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', size: 0 },
]

const output: Scenario = {
  id: 'output',
  title: 'Q3 review doc',
  description:
    'The agent creates a document and keeps writing. The card stays under the answer, as a draft until the ' +
    'changes are kept, which the end of the conversation asks once the turn is over. The request has files ' +
    'attached: they and the document open beside the chat. The document follows a template with a newer ' +
    'version, which its More menu offers to update it to, proposed in this chat. The document says which of ' +
    'its tasks the viewer is at, by a click on its words: the composer offers that to the next message as a ' +
    'pill, and a message sent with it goes back there.',
  history: history([user('Write up the Q3 platform review as a doc.', { attachments: REVIEW_FILES })]),
  files: { 'q2-review': Q2_REVIEW_PDF, 'q3-notes': Q3_NOTES, 'q3-plan': Q3_PLAN_DOCX, roadmap: ROADMAP_PPTX, budget: BUDGET_XLSX },
  templateUpdate: true,
  script: [
    ...turn(
      say(agent({ text: 'I’ll start a document for it.' })),
      streamTool(createDoc, DOCUMENT),
      { message: agent({ toolCalls: [createDoc] }), delay: 300 },
      { message: changes({ author: AGENT, createdGadgets: [{ gadgetId: 41, title: 'Q3 platform review', bindingName: 'REVIEW' }] }), delay: 200 },
      streamTool(writeDoc),
      { message: agent({ toolCalls: [writeDoc] }), delay: 300 },
      say(agent({
        text:
          'The review is drafted with the highlights first. Two things worth a look before you keep it:\n\n' +
          '- the time-to-close figure uses the median, not the mean\n- Q2 numbers are from the old board',
      })),
    ),
  ],
}

// The document's connection, a Google Doc it writes a line into as each of its tasks is done.
const NOTES = { name: 'NOTES', target: 51, resourceTitle: 'Q3 notes', vendorId: 'google' }
const MINUTE = 60_000
const appendDone = (id: number, task: string, minutesAgo: number): Extract<ActionLogEntry, { type: 'action' }> => ({
  id,
  type: 'action',
  state: 'pending',
  gatekeeperId: NOTES.target,
  from: 'gadget',
  gadgetId: 41,
  resourceTitle: NOTES.resourceTitle,
  createdAt: new Date(Date.now() - minutesAgo * MINUTE),
  description: {
    title: `Append “${task}” to Q3 notes`,
    description: 'Adds one line at the end of **Q3 notes**.',
    fields: [{ label: 'Text', kind: 'text', value: `Done: ${task}` }],
    descriptionIsComplete: true,
    implementsRevert: false,
    autoApprovable: true,
    actionKind: { tag: 'append', label: 'Append to document' },
  },
})

const gadgetAsks: Scenario = {
  id: 'gadget-asks',
  title: 'Q3 review asks',
  description:
    'A document that writes a line into a Google Doc as each of its tasks is ticked off, which it asks to do. ' +
    'Open it beside the chat, as its own page or in full screen: what it asked while it was used on its own, by you ' +
    'or someone it was shared with, is docked over its foot, with Always allow, Only this time and Don’t allow. ' +
    'Tick a task off to have it ask again.',
  history: history([
    user('Make the Q3 review a to-do list, and add a line to Q3 notes whenever a task is done.'),
    agent({ toolCalls: [createDoc] }),
    changes({ author: AGENT, createdGadgets: [{ gadgetId: 41, title: 'Q3 platform review', bindingName: 'REVIEW' }] }),
    merge(),
    agent({ text: 'Done. Each task you tick off asks to add a line to Q3 notes, so nothing is written there without you.' }),
  ]),
  gadgetAsks: {
    gadgetId: 41,
    connection: NOTES,
    waiting: [
      appendDone(1001, 'Summarise the quarter’s incidents', 180),
      appendDone(1002, 'Chart deploy frequency against Q2', 42),
      {
        ...appendDone(1003, 'Share', 42),
        description: {
          title: 'Share Q3 notes with the platform team',
          description: 'Gives **platform-team@example.com** edit access to **Q3 notes**.',
          fields: [{ label: 'With', kind: 'list', items: ['platform-team@example.com'] }, { label: 'Role', kind: 'inline', value: 'Editor' }],
          descriptionIsComplete: true,
          implementsRevert: true,
          autoApprovable: false,
          actionKind: { tag: 'share', label: 'Share document' },
        },
      },
    ],
  },
  script: when('onSend', turn(say(agent({ text: 'What it asked for waits on the document itself, over its foot.' })))),
}

const RATES_BASE ='b000000000000000000000000000000000000052'
const checkout = call(
  'createWorktree',
  { title: 'rates', bindingName: 'RATES', commitId: RATES_BASE },
  { output: { worktreeId: 52, baseCommit: RATES_BASE } },
)

const worktree: Scenario = {
  id: 'worktree',
  title: 'Rates fix',
  description:
    'The agent checked out a repository and fixed it there. Its card opens the worktree beside the chat: ' +
    'its code as it is, with what changed since it was made and its commits in its history.',
  history: history([
    user('The expenses tool rounds conversions wrong. Can you fix it in the rates repo?'),
    agent({ toolCalls: [checkout] }),
    agent({ text: 'Conversions now round to the cent, with a test for it. Both commits are in the worktree.' }),
  ]),
  worktrees: {
    52: {
      title: 'rates',
      files: {
        'src/rates.ts': "/** Converts between currencies at the day's rate. */\nexport const convert = (amount: number, rate: number) =>\n  Math.round(amount * rate * 100) / 100\n",
        'src/rates.test.ts': "import { expect, it } from 'vitest'\nimport { convert } from './rates'\n\nit('rounds to the cent', () => {\n  expect(convert(10, 1.23456)).toBe(12.35)\n})\n",
        'src/index.ts': "export * from './rates'\n",
        'README.md': '# Rates\n\nCurrency conversion for the expenses tool.\n',
        'docs/rounding.md': '# Rounding\n\nEvery conversion rounds **to the cent**, half away from zero:\n\n| Amount | Rate | Converted |\n| --- | --- | --- |\n| 10 | 1.23456 | 12.35 |\n| 3 | 0.3333 | 1.00 |\n\nThe test in `src/rates.test.ts` holds it there.\n',
        'docs/rounding.pdf': ROUNDING,
        'package.json': '{\n  "name": "rates",\n  "type": "module"\n}\n',
      },
      changed: ['src/rates.ts', 'src/rates.test.ts', 'docs/rounding.md', 'docs/rounding.pdf'],
      commits: [
        { message: 'Round conversions to the cent', minutesAgo: 3 },
        { message: 'Add a test for rounding', minutesAgo: 5 },
      ],
    },
  },
  blobs: { [ROUNDING.oid]: ROUNDING_PDF },
  script: [],
}

const JOKES_BASE = 'b000000000000000000000000000000000000053'
const jokesCheckout = call(
  'createWorktree',
  { title: 'Jokes', bindingName: 'JOKES', commitId: JOKES_BASE },
  { output: { worktreeId: 53, baseCommit: JOKES_BASE } },
)

const worktreePending: Scenario = {
  id: 'worktree-pending',
  title: 'Jokes, not kept yet',
  description:
    'The agent made a new worktree and wrote a Markdown file, a picture and a PDF in it, which wait to be kept. ' +
    'Its card opens the worktree beside the chat, showing the files as the chat has them: the picture and the PDF as what they are.',
  history: history([
    user('Make a markdown file in a worktree with a joke.'),
    agent({ toolCalls: [jokesCheckout] }),
    changes({ author: AGENT, change: { 53: [
      ['joke.md', { set: '# A joke\n\n**Why don’t scientists trust atoms?** Because they make up everything.\n' }],
      ['smiley.png', { setBytes: SMILEY }],
      ['hello.pdf', { set: HELLO_PDF_TEXT }],
    ] } }),
    agent({ text: 'I made a Markdown file with a joke in it, a smiley and a PDF to go with it, in the Jokes worktree.' }),
  ]),
  worktrees: {
    53: { title: 'Jokes', files: {}, changed: [], commits: [] },
  },
  blobs: { [SMILEY.oid]: SMILEY_PNG },
  script: [],
}

const errors: Scenario = {
  id: 'errors',
  title: 'Flaky model',
  description: 'Only the last error offers Retry. Retry it for an answer; the next prompt runs out of credits.',
  history: history([
    user('Summarise yesterday’s incidents.'),
    error('The model provider returned 529 (overloaded).'),
    user('Try again please.'),
  ]),
  script: [
    ...turn(
      streamText('Yesterday there were two incidents. The first'),
      { stream: { type: 'streamReset' }, delay: 600 },
      streamText('Yesterday there were two'),
      { message: error('The connection to the model was lost while it was answering.'), delay: 500 },
    ),
    ...when('onRetry', turn(
      say(agent({
        text: 'Yesterday there were two incidents: a 14-minute API slowdown at 09:40 and a failed deploy at 16:05 that was rolled back.',
      })),
    )),
    { message: user('And the day before?'), delay: 1500 },
    ...turn({ message: error('You’ve used all of this month’s credits.', { code: 'usage_limit' }), delay: 800 }),
  ],
}

const outOfCredits: Scenario = {
  id: 'out-of-credits',
  title: 'Quarterly numbers',
  description:
    'Send a message: today’s free requests have run out, and the way on opens by itself. Connect ' +
    'Cloudflare (its window stays empty: close it and come back), then choose an account, which has too ' +
    'little on it, so what is left is to add credits. Put it away, and Continue opens it again.',
  history: history([
    user('What were our top three costs last quarter?'),
    agent({ text: 'Compute at $41,200, storage at $18,900 and egress at $7,300. Compute grew 9% on the quarter before.' }),
  ]),
  script: when('onSend', turn({ message: error('You’ve used all of today’s free requests.', { code: 'usage_limit' }), delay: 600 })),
}

const storageFull: Scenario = {
  id: 'storage-full',
  title: 'Design archive',
  description:
    'A workspace whose storage is full. Over the composer is how full it is, which opens to what no longer ' +
    'works there. Send a message: the turn is refused, with no Retry, and what to do instead under it. Send ' +
    'one with a file over 1 MB: it is not uploaded, and why is said over the composer.',
  storageBytes: 9_640_000_000,
  history: history([
    user('How many of the scans in the archive are duplicates?'),
    agent({ text: 'Of the 4,812 scans, 1,306 are exact duplicates of another. They take up 2.1 GB between them.' }),
  ]),
  script: when('onSend', turn({
    message: error('This workspace’s storage is full (9.6 of 10 GB used), so the agent can’t run.', { code: 'storage_full' }),
    delay: 600,
  })),
}

const sendRefused: Scenario = {
  id: 'send-refused',
  title: 'Incident summary',
  description:
    'Messages take a moment to go, and the workspace refuses the first. Answer, with a file ' +
    'attached, and send: the draft stays, dimmed, while it goes, then the refusal shows over the composer ' +
    'with the text and the file both still there. Send again and it goes.',
  history: history([
    user('Summarise yesterday’s incidents.'),
    agent({ text: 'Two incidents: a 14-minute API slowdown at 09:40, and a failed deploy at 16:05 that was rolled back.' }),
  ]),
  refusals: ['The workspace is busy saving the last changes. Try again in a moment.'],
  sendDelay: 700,
  script: when('onSend', turn(say(agent({ text: 'Got it, and the file too. The slowdown was the cache warming after the deploy at 09:30.' })))),
}

const LOGO_SVG = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8">\n' +
  '  <circle cx="4" cy="4" r="3" fill="#f6821f"/>\n' +
  '  <script>alert(document.domain)</script>\n' +
  '</svg>\n',
)
// A 32×32 PNG, a check of two oranges.
const SWATCH_PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAOUlEQVR42mP41iSPFf2P0cOKSFXPMGrBqAVDwAJqGYRL/agFoxYMBQtGi4pRC0YtGK0PRi0YtQCIAJTHQFs8p2wmAAAAAElFTkSuQmCC'),
  (char) => char.charCodeAt(0),
)

const untrustedContent: Scenario = {
  id: 'untrusted-content',
  title: 'Brand assets',
  description:
    'Files and replies that could run or fetch something are shown without running or fetching it. The SVG ' +
    'sent has a script in it, and is shown as a picture, which never runs it, here and beside the chat; ' +
    'opened in a tab of its own it has no origin, so it would not run as the app. The PNG is pixels. The reply links an image from elsewhere rather than ' +
    'loading it, shows the one it carries, keeps the text of a link that would run script, and shows no HTML.',
  history: history([
    user('Here are the logo and the swatch for the brand page.', {
      attachments: [
        { id: 'logo', name: 'logo.svg', mimeType: 'image/svg+xml', size: LOGO_SVG.length, content: LOGO_SVG },
        { id: 'swatch', name: 'swatch.png', mimeType: 'image/png', size: SWATCH_PNG.length, content: SWATCH_PNG },
      ],
    }),
    agent({
      text:
        'Thanks. The logo has a script in it, which I’ve left out of the page; the swatch is the brand orange:\n\n' +
        '![The swatch](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAOUlEQVR42mP41iSPFf2P0cOKSFXPMGrBqAVDwAJqGYRL/agFoxYMBQtGi4pRC0YtGK0PRi0YtQCIAJTHQFs8p2wmAAAAAElFTkSuQmCC)\n\n' +
        'The page will look like the mock-up: ![Brand page mock-up](https://assets.example.com/brand-page.png?viewer=ada)\n\n' +
        '- [Check the colours](javascript:alert(document.domain)) before it goes out\n' +
        '- Ask <b onmouseover="alert(1)">design</b> at [design@example.com](mailto:design@example.com) about the logo\n' +
        '- The style guide is at [brand.example.com](https://brand.example.com)',
    }),
  ]),
  script: when('onSend', turn(say(agent({ text: 'Noted.' })))),
}

const hiring = 'I’ll add a hiring section after the highlights: two backend engineers in Q4, and a platform lead early next year. It is in the document now.'

const workspaceRestart: Scenario = {
  id: 'workspace-restart',
  title: 'Q3 review doc',
  description:
    'The workspace restarts while the agent is writing, as for a deploy, and is back a few seconds later. ' +
    'The conversation stays as it is, then is read again and carries on; what was being written starts over, ' +
    'as the server writes it again. Open the document beside the chat first to see it reload quietly, and ' +
    'type a draft to see it kept.',
  history: history([
    user('Write up the Q3 platform review as a doc.'),
    agent({ toolCalls: [createDoc] }),
    changes({ author: AGENT, createdGadgets: [{ gadgetId: 41, title: 'Q3 platform review', bindingName: 'REVIEW' }] }),
    agent({ text: 'The review is drafted, with the highlights first.' }),
    changes(),
    merge(),
    user('Add a section on hiring.'),
  ]),
  script: [
    ...turn(
      { message: agent({ toolCalls: [call('readFile', { workpiece: 'REVIEW', filename: 'content.md' })] }), delay: 2500 },
      streamText(hiring.slice(0, 60)),
      { restart: 3000, delay: 300 },
      // Once the workspace is back, the reply is written again from the start.
      after(3500, say(agent({ text: hiring }))),
    ),
  ],
}

const owners = 'Owners are on the team page: match each step to whoever ran it last time.'

const connectionLost: Scenario = {
  id: 'connection-lost',
  title: 'Launch checklist',
  description:
    'The app loses its connection to the backend while the agent works, as on a train going into a tunnel, ' +
    'and has it back eight seconds later. After a moment the island at the top says so: swipe it up to put it ' +
    'away. Sending, stopping or approving meanwhile does ' +
    'nothing but bring it back, with a shake, and the draft stays. The agent carries on meanwhile, and once the ' +
    'connection is back the conversation catches up with what it wrote.',
  history: history([
    user('Draft the launch checklist for Thursday.'),
    agent({ text: 'A first pass: the freeze on Tuesday, a dry run on Wednesday, and the launch at 10:00 on Thursday.' }),
    user('Add who owns each step.'),
  ]),
  script: [
    ...turn(
      streamReasoning(owners),
      { disconnect: 8000, delay: 600 },
      // Written while the app cannot hear it, which reads it once it is back.
      {
        message: agent({ reasoning: owners, text: 'The freeze is Grace’s, the dry run Alan’s and the launch yours. Each step says so now.' }),
        delay: 3000,
      },
    ),
    ...when('onSend', turn(say(agent({ text: 'Noted.' })))),
  ],
}

const sharedWorkspace: Scenario = {
  id: 'shared-workspace',
  title: 'Hiring plan',
  description:
    'A workspace Grace Hopper owns and shared with you. Open its page from the crumb: its More menu offers to ' +
    'remove it from your list, not to delete it, which is hers to do. Removing it goes back to the scenarios, ' +
    'standing in for home. Any other scenario is your own, and its page offers to delete it.',
  owner: { type: 'user', id: 'grace@example.com', name: 'Grace Hopper' },
  history: history([
    user('What is left to decide on the hiring plan?'),
    agent({ text: 'Only the platform lead’s start date: Grace suggested January, and the budget allows it from February.' }),
  ]),
  script: when('onSend', turn(say(agent({ text: 'Noted. I’ve put it in the plan.' })))),
}

const steerSlash: Scenario = {
  id: 'steer-slash',
  title: 'Release notes',
  description:
    'A slash command, a switch of model, a message sent while the agent works (dimmed until it is read), and a ' +
    'compaction, whose divider opens to the summary the agent is left with. Send a message while it streams to ' +
    'queue one yourself.',
  compactionSummary:
    '## What was asked\n\n' +
    'Release notes for the dashboard, from the changes merged since Monday, grouped by area and written for customers.\n\n' +
    '## Where it stands\n\n' +
    '- Three changes merged: the tickets chart now covers **twelve weeks**, and CSV exports of large boards no longer time out.\n' +
    '- The first draft was grouped under **Charts** and **Exports**.\n\n' +
    '## Still to do\n\n' +
    'Keep the notes under 100 words.',
  history: history([
    slashCommand({ name: 'release-notes', args: 'for the dashboard, since Monday', commandPosition: 0, expandsTo: 'Draft release notes from the merged changes since Monday.' }),
    agent({ author: FAST_AGENT, text: 'Three changes merged since Monday. Do you want them grouped by area?' }),
    user('Yes, and write them for customers.'),
  ]),
  script: [
    ...turn(
      streamText('**Charts**\n\n- The tickets chart now covers twelve weeks.\n\n'),
      { metadata: { queuedSteers: [{ text: 'Keep it under 100 words.', author: VIEWER }] }, delay: 300 },
      streamText('**Exports**\n\n- CSV exports of large boards no longer time out.\n\n'),
      {
        message: agent({
          text:
            '**Charts**\n\n- The tickets chart now covers twelve weeks.\n\n' +
            '**Exports**\n\n- CSV exports of large boards no longer time out.',
        }),
        delay: 300,
      },
      { metadata: { queuedSteers: undefined }, delay: 500 },
      { message: user('Keep it under 100 words.', { steered: true }), delay: 0 },
      say(agent({ text: 'Shortened: **twelve-week charts** and **reliable CSV exports** for large boards.' })),
    ),
    { message: compactCommand(), delay: 1500 },
    { agentActive: true, delay: 200 },
    { stream: { type: 'compacting' }, delay: 300 },
    { metadata: { compactedTo: 6 }, delay: 1800 },
    { stream: { type: 'compacted' }, delay: 0 },
    { agentActive: false, delay: 200 },
  ],
}

/** One exchange of the long history; `round` varies what it contains. */
const longRound = (round: number): Array<MessageSource | MessageSource[]> => {
  const file = `src/module-${round % 7}.ts`
  const work = [call('readFile', { filename: file }), call('editFile', { filename: file, textToReplace: 'a', replacement: 'b' })]
  const check = call('executeCode', { code: `await run(${round})\n` }, round % 9 === 4 ? { error: 'Timed out after 30s.' } : { output: 'ok\n' })
  return [
    user(`Request ${round + 1}: update ${file} and check it still runs.`),
    agent({ text: `Looking at \`${file}\`.`, toolCalls: [work[0]] }),
    agent({ toolCalls: [work[1]] }),
    ...(round % 5 === 0 ? [observation({ title: `Issue PLAT-${200 + round}`, description: 'Read the issue and its comments.' })] : []),
    agent({ reasoning: 'Run it to be sure.', toolCalls: [check] }),
    ...(round % 6 === 1 ? [action({ title: `Comment on PLAT-${200 + round}`, state: 'approved', fields: [{ label: 'Body', kind: 'text', value: `Updated ${file}.` }] })] : []),
    ...(round % 6 === 3 ? [action({ title: `Label PLAT-${200 + round}`, kind: LABEL_KIND, autoApprovedBy: VIEWER })] : []),
    ...(round % 10 === 6 ? [useGadget()] : []),
    ...(round % 11 === 7 ? [changes(), merge()] : []),
    ...(round % 13 === 8 ? [error('The model provider returned 529 (overloaded).')] : []),
    ...(round % 17 === 9 ? [agentCallback('onTicket', '{ key: "PLAT-230" }', 'TICKETS')] : []),
    agent({
      author: round % 20 >= 10 ? FAST_AGENT : AGENT,
      text: `Updated \`${file}\`${round % 9 === 4 ? ', but the check timed out' : ' and the check passes'}.${' More detail follows.'.repeat(round % 4)}`,
    }),
  ]
}

const longRounds = Array.from({ length: 60 }, (_, round) => longRound(round).flat())

const longHistory: Scenario = {
  id: 'long-history',
  title: 'A long conversation',
  description: 'More than 300 mixed messages, to exercise paging and virtual pages. It ends in a message with an image to open beside the chat. Send a message for a new answer.',
  history: history([
    ...longRounds.flat(),
    user('Does src/module-2.ts still pass?', { attachments: [REVIEW_FILES[0]] }),
    agent({ text: 'Yes: `src/module-2.ts` has passed every check since.' }),
  ]),
  script: when('onSend', turn(say(agent({ text: 'Noted. That makes sixty-one.' })))),
}

const collaborator: Scenario = {
  id: 'collaborator',
  title: 'Someone else writes',
  description:
    'A long conversation shared with Grace. Scroll up into it: after a few seconds Grace sends a message and the agent answers her, ' +
    'and the place you are reading stays where it is. Send a message of your own from up there and you are taken to it.',
  owner: { type: 'user', id: 'grace@example.com', name: 'Grace Hopper' },
  history: history(longRounds.flat()),
  script: [
    { message: user('Can we move the start date to February?', { author: { type: 'user', id: 'grace@example.com', name: 'Grace Hopper' } }), delay: 6000 },
    ...turn(say(agent({ text: 'Done: the start date is February now.' }))),
    ...when('onSend', turn(say(agent({ text: 'Noted.' })))),
  ],
}

const agents: Scenario = {
  id: 'agents',
  title: 'Support agents',
  description: 'A workspace whose gadgets start agents. Open the workspace from the crumb: its Chats tab lists the runs that want you (waiting, failed, ready for review, at work) with what each last said, and folds the rest by agent; its Agents tab lists each agent.',
  history: history([user('Which of our agents answers the support inbox?')]),
  script: turn(say(agent({ text: 'The **Inbox helper**: Inbox starts it for each email that arrives. Its runs are on the workspace’s Chats tab, and under its Agents tab.' }))),
  // Its runs are among its chats, each with what it said.
  agents: { spawners: EXAMPLE_AGENT_SPAWNERS, gadgets: [...EXAMPLE_GADGETS].map(([id, title]) => ({ id, title })), runs: [] },
  workspace: agentRuns(),
}

/** Every scripted chat, in the order the picker lists them. */
// The decisions doc the workspace is connected to, which its connection draws beside the chat.
const DECISIONS_DOC = { gatekeeperId: 61, title: 'Platform decisions', paragraphs: [
  'Decisions the platform team made this quarter, newest last.',
  'Move the dashboard to the new chart library before Q4 planning.',
  'Keep the on-call rotation at one week; revisit after the incident review.',
] }
const appendDecision = call('executeCode', { code: 'await env.DECISIONS.appendText("Retire the old metrics endpoint by November.")\n' }, { output: 'Queued for approval.\n' })

const docEdit: Scenario = {
  id: 'doc-edit',
  title: 'Decisions doc',
  description:
    'The agent adds a line to a Google Doc the workspace is connected to. The doc opens beside the chat as its ' +
    'service draws it, with the line waiting to be kept marked in it; the action card’s resource opens it again. ' +
    'Keep it, and the doc reads again with the line in it. Or send something first: the agent goes on with ' +
    'the line still waiting where it was made.',
  history: history([user('Add that we’re retiring the old metrics endpoint by November to the decisions doc.')]),
  doc: DECISIONS_DOC,
  script: [...turn(
    say(agent({ text: 'I’ll add it at the end of the decisions doc.' })),
    streamTool(appendDecision),
    { message: agent({ toolCalls: [appendDecision] }), delay: 300 },
    {
      message: action({
        title: 'Append to Platform decisions',
        description: 'Adds one paragraph at the end of **Platform decisions**.',
        gatekeeperId: DECISIONS_DOC.gatekeeperId,
        resource: { title: 'Platform decisions', url: 'https://docs.google.com/document/d/platform-decisions' },
        fields: [{ label: 'Text', kind: 'text', value: 'Retire the old metrics endpoint by November.' }],
      }),
      delay: 200,
    },
    say(agent({ text: 'It’s waiting at the end of the doc. Keep it and it goes in.' })),
  ), ...when('onSend', turn(
    { message: agent({ reasoning: 'They went on without keeping it. Answer, and leave the line as it is.' }), delay: 1500 },
    say(agent({ text: 'Noted. The line is still waiting to be kept.' })),
  ))],
}

const DECISIONS = ['Retire the old metrics endpoint by November.', 'Move alerts to the new pager in Q1.', 'Freeze the v1 API in March.']
const appendDecisions = call('executeCode', { code: DECISIONS.map((line) => `await env.DECISIONS.appendText(${JSON.stringify(line)})`).join('\n') + '\n' }, { output: 'Queued.\n' })

const autoEdits: Scenario = {
  id: 'auto-edits',
  title: 'Decisions doc, in Auto',
  description:
    'A chat in Auto adds three lines to a Google Doc. Nothing is asked: each action is in the conversation ' +
    'where it was made, says Auto, and is applied as the turn ends, without moving.',
  mode: 'auto',
  history: history([user('Add this quarter’s three decisions to the decisions doc.')]),
  doc: DECISIONS_DOC,
  script: turn(
    say(agent({ text: 'I’ll add all three at the end of the decisions doc.' })),
    streamTool(appendDecisions),
    { message: agent({ toolCalls: [appendDecisions] }), delay: 300 },
    ...DECISIONS.map((line) => ({
      message: action({
        title: 'Append to Platform decisions',
        description: 'Adds one paragraph at the end of **Platform decisions**.',
        kind: { tag: 'docs.append', label: 'Append to a document' },
        gatekeeperId: DECISIONS_DOC.gatekeeperId,
        resource: { title: 'Platform decisions', url: 'https://docs.google.com/document/d/platform-decisions' },
        fields: [{ label: 'Text', kind: 'text' as const, value: line }],
      }),
      // Together, as the server posts what a call queued once the call returns.
      delay: 20,
    })),
    say(agent({ text: 'All three are in the doc now, at the end.' })),
  ),
}

const multiPhaseRun = call(
  'executeCode',
  { code: '// Add paragraph to decisions doc\nexport default async function (env) {\n  return await env.DECISIONS.appendText("Shipped unified activity rollups.")\n}\n' },
  { output: 'Appended paragraph.\n' },
)

const multiPhase: Scenario = {
  id: 'multi-phase',
  title: 'Multi-phase rollup & live intent',
  description:
    'Shows live mid-turn mascot status and executeCode // intent while working, collapsing multi-step phases above each visible assistant reply.',
  history: history([user('Review the decisions doc, add a summary paragraph, and update the chart.')]),
  script: turn(
    streamReasoning('Checking the existing decisions doc and chart files before editing.'),
    streamTool(reads[0]),
    { message: agent({ reasoning: 'Checking the existing decisions doc and chart files before editing.', toolCalls: [reads[0]] }), delay: 300 },
    say(agent({ text: 'Reviewed the worker query.' })),
    streamTool(edit),
    streamTool(write),
    { message: agent({ toolCalls: [edit, write] }), delay: 300 },
    say(agent({ text: 'Updated the chart and trend helpers.' })),
    streamTool(multiPhaseRun),
    { stream: { type: 'toolOutputDelta', toolCallId: multiPhaseRun.toolCallId, delta: '' }, delay: 1400 },
    { message: agent({ toolCalls: [multiPhaseRun] }), delay: 300 },
    say(agent({ text: 'All done — I updated the chart to 12 weeks and appended the summary paragraph to the decisions doc.' })),
  ),
}

const JIRA_LOGO = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M21 2H11a4.5 4.5 0 0 0 4.5 4.5h2V8.5A4.5 4.5 0 0 0 22 13V3a1 1 0 0 0-1-1z' fill='%232684FF'/%3E%3Cpath d='M16 7H6a4.5 4.5 0 0 0 4.5 4.5h2v2A4.5 4.5 0 0 0 17 18V8a1 1 0 0 0-1-1z' fill='%230052CC'/%3E%3Cpath d='M11 12H1a4.5 4.5 0 0 0 4.5 4.5h2v2A4.5 4.5 0 0 0 12 23V13a1 1 0 0 0-1-1z' fill='%232684FF'/%3E%3C/svg%3E"
const PAGERDUTY_LOGO = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect x='2' y='2' width='20' height='20' rx='5' fill='%2306AC38'/%3E%3Cpath d='M9 7h3.6a3.2 3.2 0 0 1 0 6.4H9V7zm0 6.4V18' fill='none' stroke='%23fff' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E"
const GOOGLE_LOGO = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Ccircle cx='12' cy='12' r='9' fill='%234285F4'/%3E%3C/svg%3E"
const GDOC_ICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M6 2.5h8.5L19 7v13.5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-17a1 1 0 0 1 1-1z' fill='%234285F4'/%3E%3Cpath d='M14.5 2.5V7H19z' fill='%23A1C2FA'/%3E%3Cpath d='M8 11h8M8 14h8M8 17h5' stroke='%23fff' stroke-width='1.5' stroke-linecap='round'/%3E%3C/svg%3E"
const GMAIL_ICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect x='2' y='4' width='20' height='16' rx='3' fill='%23EA4335'/%3E%3Cpath d='M4 7l8 6 8-6' fill='none' stroke='%23fff' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E"
const GCAL_ICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect x='3' y='4' width='18' height='17' rx='3' fill='%234285F4'/%3E%3Crect x='3' y='9' width='18' height='12' rx='2' fill='%23fff' fill-opacity='.92'/%3E%3Ctext x='12' y='18' text-anchor='middle' font-size='9' font-weight='700' fill='%231967D2' font-family='sans-serif'%3E18%3C/text%3E%3C/svg%3E"
const STORY_ICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Crect width='16' height='16' rx='3' fill='%2363BA3C'/%3E%3Cpath d='M5 3.5h6v9L8 10.2 5 12.5z' fill='%23fff'/%3E%3C/svg%3E"

const MOCK_ITEM_CSS = '.c{display:flex;flex-direction:column;gap:8px;min-width:0;padding:12px 14px;border-radius:14px;background:var(--color-kumo-tint,#f5f5f5);color:var(--text-color-kumo-default,#111)}.top{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0;font-size:13px;line-height:16px;color:var(--text-color-kumo-subtle,#666)}.ico{width:16px;height:16px;flex:none;border-radius:3px}.key{font-weight:500}.sp{flex:1 1 auto}.loz{display:inline-flex;align-items:center;min-height:18px;padding:2px 6px;border-radius:4px;font-size:11px;font-weight:600;text-transform:uppercase}.t-n{background:var(--color-kumo-fill,rgba(0,0,0,.05));color:var(--text-color-kumo-subtle,#666);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.08))}.ttl{margin:0;font-size:15px;line-height:20px;font-weight:600}.body{margin:0;font-size:14px;line-height:20px}.sep{height:1px;margin:2px 0;background:var(--color-kumo-line,rgba(0,0,0,.08))}.attrs{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:6px 16px;margin:0;font-size:13px;line-height:18px}.attrs dt{color:var(--text-color-kumo-subtle,#666)}.attrs dd{margin:0;display:flex;flex-wrap:wrap;gap:4px}.tag{display:inline-flex;align-items:center;height:20px;padding:0 6px;border-radius:4px;font-size:12px;background:var(--color-kumo-base,#fff);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.08))}'

const MOCK_JIRA_STORY_HTML = `<style>${MOCK_ITEM_CSS}</style><div class="c"><div class="top"><img class="ico" src="${STORY_ICON}" alt=""><span class="key">GADGETS &middot; new</span><span class="sp"></span><span class="loz t-n">To do</span></div><p class="ttl">Let people add gatekeepers to an existing Cloudflare OS install</p><p class="body">Customers can&#39;t add a gatekeeper without a new release. Draft fix in GitLab !776.</p><div class="sep"></div><dl class="attrs"><dt>For</dt><dd>External users (public catalog)</dd><dt>Effort</dt><dd>Medium</dd><dt>Source</dt><dd>Enabler</dd><dt>Labels</dt><dd><span class="tag">gk-request</span><span class="tag">gk-external</span></dd></dl></div>`

const MOCK_JIRA_SECOND_HTML = `<style>${MOCK_ITEM_CSS}</style><div class="c"><div class="top"><img class="ico" src="${STORY_ICON}" alt=""><span class="key">GADGETS &middot; new</span><span class="sp"></span><span class="loz t-n">To do</span></div><p class="ttl">Export a board as PDF from the gadget menu</p><div class="sep"></div><dl class="attrs"><dt>Labels</dt><dd><span class="tag">gk-request</span></dd></dl></div>`

const MOCK_GMAIL_HTML = '<style>.m{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-radius:14px;background:var(--color-kumo-tint,#f5f5f5);color:var(--text-color-kumo-default,#111)}.hdr{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 12px;margin:0;font-size:12.5px;line-height:18px}.hdr dt{color:var(--text-color-kumo-subtle,#666)}.hdr dd{margin:0;display:flex;flex-wrap:wrap;gap:4px;min-width:0;overflow-wrap:anywhere}.pill{display:inline-flex;align-items:center;padding:0 7px;min-height:20px;border-radius:999px;font-size:12px;background:var(--color-kumo-base,#fff);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.08))}.sep{height:1px;background:var(--color-kumo-line,rgba(0,0,0,.08))}.subj{margin:0;font-size:15px;line-height:20px;font-weight:600}.body{margin:0;font-size:13.5px;line-height:20px;white-space:pre-wrap}.att{display:flex;flex-wrap:wrap;gap:6px}.chip{display:inline-flex;align-items:center;gap:6px;padding:3px 8px;border-radius:8px;font-size:12px;background:var(--color-kumo-base,#fff);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.1))}.sz{color:var(--text-color-kumo-subtle,#666)}</style><div class="m"><dl class="hdr"><dt>To</dt><dd><span class="pill">design-review@cloudflare.com</span></dd><dt>Cc</dt><dd><span class="pill">kenton@cloudflare.com</span></dd></dl><div class="sep"></div><p class="subj">Q1 gatekeeper resource cards rollout</p><p class="body">Hi team, here is the rollout brief for gatekeeper-authored approval cards covering Linear, GitHub, Gmail, and Calendar.</p><div class="att"><span class="chip">rollout-brief.pdf <span class="sz">142 KB</span></span></div></div>'

const MOCK_CALENDAR_HTML = '<style>.ev{display:flex;gap:12px;align-items:flex-start;padding:12px 14px;border-radius:14px;background:var(--color-kumo-tint,#f5f5f5);color:var(--text-color-kumo-default,#111)}.cal{flex:none;width:44px;border-radius:10px;overflow:hidden;text-align:center;background:var(--color-kumo-base,#fff);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.1))}.mo{padding:2px 0;font-size:10px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;background:color-mix(in srgb,var(--color-kumo-info,#2563eb) 16%,transparent);color:var(--color-kumo-info,#2563eb)}.dy{padding:4px 0 5px;font-size:18px;line-height:20px;font-weight:700;font-variant-numeric:tabular-nums}.info{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1}.ttl{margin:0;font-size:15px;line-height:20px;font-weight:600}.meta{margin:0;font-size:13px;line-height:18px;color:var(--text-color-kumo-subtle,#666)}.guests{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}.g{display:inline-flex;align-items:center;padding:0 7px;min-height:20px;border-radius:999px;font-size:12px;background:var(--color-kumo-base,#fff);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.08))}</style><div class="ev"><div class="cal"><div class="mo">Dec</div><div class="dy">18</div></div><div class="info"><p class="ttl">Gatekeeper cards design sync</p><p class="meta">Thu, Dec 18 &middot; 10:00 AM - 10:45 AM (America/New_York)</p><p class="meta">Google Meet &middot; Sends invitations to all guests</p><div class="guests"><span class="g">ada@cloudflare.com</span><span class="g">grace@cloudflare.com</span></div></div></div>'

const RESOURCE_CARD_VENDORS = [
  { id: 'jira', description: { displayName: 'Jira', url: 'https://jira.example.com', logo: { url: JIRA_LOGO } }, supportedResources: [] },
  { id: 'pagerduty', description: { displayName: 'PagerDuty', url: 'https://pagerduty.example.com', logo: { url: PAGERDUTY_LOGO } }, supportedResources: [] },
  {
    id: 'google',
    description: { displayName: 'Google', url: 'https://docs.google.com', logo: { url: GOOGLE_LOGO } },
    supportedResources: [
      { id: 'google-doc', urlPattern: 'https://docs.google.com/document/d/:docId/*', title: 'Google Doc', description: '', icon: { url: GDOC_ICON } },
      { id: 'gmail', urlPattern: 'https://mail.google.com/*', title: 'Gmail', description: '', icon: { url: GMAIL_ICON } },
      { id: 'google-calendar', urlPattern: 'https://calendar.google.com/*', title: 'Google Calendar', description: '', icon: { url: GCAL_ICON } },
    ],
  },
] as unknown as GatekeeperVendorInfo[]

const PLAN_DOC = {
  gatekeeperId: 62,
  title: 'Gadgets Q1 plan',
  paragraphs: [
    'Goals: Ship gatekeeper installs without a release, so an admin can add Jira, Linear or GitLab from the catalog in under a minute.',
    'Bring resource cards to the chat for Jira first, then GitHub and Linear.',
    'Risks: Services without cards must still read well in the chat.',
  ],
}

const resourceCards: Scenario = {
  id: 'resource-cards',
  title: 'Gatekeeper resource cards',
  description:
    'Shows gatekeeper-authored static HTML approval cards (Jira ticket expanded and collapsed, Gmail email envelope, ' +
    'Google Calendar invite), PagerDuty default Request fallback with service logo, Google Doc sidebar preview tile, ' +
    'and the batch KeepChangesCard approval footer.',
  doc: PLAN_DOC,
  vendors: RESOURCE_CARD_VENDORS,
  connections: [
    { gatekeeperId: 71, vendorId: 'jira', resourceTitle: 'Jira · Gadgets board', resourceUrl: 'https://jira.example.com/projects/GADGETS' },
    { gatekeeperId: 72, vendorId: 'pagerduty', resourceTitle: 'PagerDuty · Platform on-call', resourceUrl: 'https://pagerduty.example.com/incidents/4821' },
    { gatekeeperId: 73, vendorId: 'google', resourceTypeId: 'gmail', resourceTitle: 'Gmail · ada@cloudflare.com', resourceUrl: 'https://mail.google.com/mail/u/0/' },
    { gatekeeperId: 74, vendorId: 'google', resourceTypeId: 'google-calendar', resourceTitle: 'Google Calendar · Primary', resourceUrl: 'https://calendar.google.com/calendar/u/0/' },
  ],
  actionCards: {
    'Create Story: Let people add gatekeepers to an existing install': MOCK_JIRA_STORY_HTML,
    'Create Story: Export a board as PDF from the gadget menu': MOCK_JIRA_SECOND_HTML,
    'Send email: Q1 gatekeeper resource cards rollout': MOCK_GMAIL_HTML,
    'Create calendar event: Gatekeeper cards design sync': MOCK_CALENDAR_HTML,
  },
  history: history([
    user('Draft the two intake stories in GADGETS, email the rollout brief, schedule the design sync, acknowledge PagerDuty #4821, and add the rollout note to the Q1 plan doc.'),
    agent({ text: 'I’ve queued both stories, the rollout email, the calendar invite, the PagerDuty acknowledgement, and the Q1 plan doc edit. Review and approve below.' }),
    action({
      title: 'Create Story: Let people add gatekeepers to an existing install',
      description: 'Create a new **Story** in project **GADGETS**.',
      gatekeeperId: 71,
      resource: { title: 'Jira · Gadgets board', url: 'https://jira.example.com/projects/GADGETS' },
      fields: [
        { label: 'Project ID', kind: 'inline', value: '10420' },
        { label: 'Summary', kind: 'inline', value: 'Let people add gatekeepers to an existing Cloudflare OS install' },
        { label: 'Description', kind: 'text', value: "Customers can't add a gatekeeper without a new release. Draft fix in GitLab !776.", syntax: 'markdown' },
        { label: 'Labels', kind: 'list', items: ['gk-request', 'gk-external'] },
      ],
    }),
    action({
      title: 'Create Story: Export a board as PDF from the gadget menu',
      description: 'Create a new **Story** in project **GADGETS**.',
      gatekeeperId: 71,
      resource: { title: 'Jira · Gadgets board', url: 'https://jira.example.com/projects/GADGETS' },
      fields: [
        { label: 'Summary', kind: 'inline', value: 'Export a board as PDF from the gadget menu' },
        { label: 'Labels', kind: 'list', items: ['gk-request'] },
      ],
    }),
    action({
      title: 'Send email: Q1 gatekeeper resource cards rollout',
      description: 'Send an email from `ada@cloudflare.com`.',
      gatekeeperId: 73,
      resource: { title: 'Gmail · ada@cloudflare.com', url: 'https://mail.google.com/mail/u/0/' },
      fields: [
        { label: 'From', kind: 'inline', value: 'ada@cloudflare.com' },
        { label: 'To', kind: 'list', items: ['design-review@cloudflare.com'] },
        { label: 'Cc', kind: 'list', items: ['kenton@cloudflare.com'] },
        { label: 'Subject', kind: 'inline', value: 'Q1 gatekeeper resource cards rollout' },
        { label: 'Plain text', kind: 'text', value: 'Hi team, here is the rollout brief for gatekeeper-authored approval cards covering Linear, GitHub, Gmail, and Calendar.' },
      ],
    }),
    action({
      title: 'Create calendar event: Gatekeeper cards design sync',
      description: 'Create an event on calendar `primary`.',
      gatekeeperId: 74,
      resource: { title: 'Google Calendar · Primary', url: 'https://calendar.google.com/calendar/u/0/' },
      fields: [
        { label: 'Calendar ID', kind: 'inline', value: 'primary' },
        { label: 'Send updates', kind: 'inline', value: 'all' },
        { label: 'Event', kind: 'json', value: JSON.stringify({ title: 'Gatekeeper cards design sync', location: 'Google Meet' }, null, 2) },
      ],
    }),
    action({
      title: 'Acknowledge incident #4821',
      description: 'Acknowledge the incident so it stops escalating. It stays open and assigned to you.',
      gatekeeperId: 72,
      resource: { title: 'PagerDuty · Platform on-call', url: 'https://pagerduty.example.com/incidents/4821' },
      fields: [
        { label: 'Incident', kind: 'inline', value: '#4821 · Workers KV p99 latency over 400 ms in WNAM' },
        { label: 'Acknowledge as', kind: 'inline', value: 'Phillip Jones' },
      ],
    }),
    action({
      title: 'Edit Google Doc',
      description: 'Replace text in tab **Goals**.',
      gatekeeperId: PLAN_DOC.gatekeeperId,
      resource: { title: 'Gadgets Q1 plan', url: 'https://docs.google.com/document/d/gadgets-q1-plan' },
      fields: [{ label: 'Text', kind: 'text', value: 'Bring resource cards to the chat for Jira first, then GitHub and Linear.' }],
    }),
  ]),
  script: [],
}

const timelineEarlierQuery = call(
  'executeCode',
  {
    code:
      'const q2 = await env.METRICS.summary("q2")\n' +
      'const escalations = await env.METRICS.escalations({ quarter: "q2", minSeverity: 2 })\n' +
      'return { volume: q2.volume, closeDays: q2.medianCloseDays, sla: q2.slaMet, escalated: escalations.total }\n',
  },
  { output: '{"volume":4820,"closeDays":3.6,"sla":0.941,"escalated":318}\n' },
)
const timelineEarlierRead = call('readFile', { filename: 'reports/q2-review.md' })
const timelineEarlierTargets = call('readFile', { filename: 'config/sla-targets.json' })
const timelineEarlierGrep = call(
  'grep',
  { workpiece: 'REVIEW', pattern: 'caveat|duplicate|auto-repl', path: 'reports' },
  {
    output:
      'reports/q2-review.md:14:> Caveat: duplicate merges excluded starting May 1 (~3% reduction).\n' +
      'reports/q2-review.md:15:> Caveat: weekend auto-replies no longer pause first-response SLA.\n',
  },
)
const timelineEarlierRegions = call(
  'executeCode',
  { code: 'return await env.METRICS.byRegion("q2")\n' },
  { output: 'NA: 2,140 (3.4d) | EMEA: 1,690 (3.7d) | APAC: 990 (3.9d)\n' },
)

const timelineCheck = call(
  'executeCode',
  {
    code:
      'const q3 = await env.METRICS.summary("q3")\n' +
      'const q2 = await env.METRICS.summary("q2")\n' +
      'return {\n' +
      '  volumeDeltaPct: Math.round(((q3.volume - q2.volume) / q2.volume) * 100),\n' +
      '  medianCloseDays: q3.medianCloseDays,\n' +
      '  slaMet: q3.slaMet,\n' +
      '}\n',
  },
  { output: '{"volumeDeltaPct":-12,"medianCloseDays":3.2,"slaMet":0.958}\n' },
)
const timelineQ3Regions = call(
  'executeCode',
  {
    code:
      'const regions = await env.METRICS.byRegion("q3")\n' +
      'return regions.map((r) => `${r.region}: ${r.tickets} (${r.medianCloseDays}d, SLA ${(r.sla * 100).toFixed(1)}%)`).join("\\n")\n',
  },
  {
    output:
      'NA: 1,890 (3.0d, SLA 96.4%)\n' +
      'EMEA: 1,480 (3.3d, SLA 95.6%)\n' +
      'APAC: 870 (3.4d, SLA 95.1%)\n',
  },
)
const timelineReadSchema = call('readFile', { filename: 'src/metrics/schema.ts' })
const timelineGrepCaveats = call(
  'grep',
  { workpiece: 'REVIEW', pattern: 'excludeDuplicates|weekendAutoReply', path: 'src' },
  {
    output:
      'src/metrics/query.ts:42:  excludeDuplicates: since >= "2026-05-01",\n' +
      'src/metrics/sla.ts:19:  ignoreWeekendAutoReplies: true,\n',
  },
)

const timelineRead = call('readFile', { filename: 'src/layout.tsx' })
const timelineReadStyles = call('readFile', { filename: 'src/styles/report.css' })
const timelineReadTemplate = call('readFile', { filename: 'templates/quarterly-review.md' })
const timelineInspectMetrics = call(
  'describeBinding',
  { name: 'METRICS' },
  { output: 'MetricsService: summary(quarter), byRegion(quarter), escalations(filter), exportCsv(quarter)\n' },
)
const timelineEditMetricsHelper = call(
  'editFile',
  {
    filename: 'src/metrics/format.ts',
    textToReplace: 'const QUARTERS = ["q1", "q2"] as const',
    replacement: 'const QUARTERS = ["q1", "q2", "q3"] as const',
  },
)
const timelineValidateDoc = call(
  'executeCode',
  {
    code:
      'const doc = await env.REVIEW.readFile("content.md")\n' +
      'const headings = doc.match(/^##? .+$/gm) ?? []\n' +
      'return { bytes: doc.length, sections: headings.length, hasCaveats: doc.includes("apples-to-apples") }\n',
  },
  { output: '{"bytes":1420,"sections":4,"hasCaveats":true}\n' },
)

const timelineFirstThought = streamReasoning(
  'First pull the Q3 ticket summary and regional splits, verify both Q2 measurement caveats are still enabled in the metrics queries, and inspect recent escalations before drafting the review.',
)
const timelineWriteDoc = streamTool(writeDoc)
const delayFirst = (steps: ScriptStep[], delay: number): ScriptStep[] => {
  const [first, ...rest] = steps
  return first ? [{ ...first, on: undefined, delay }, ...rest] : []
}

const inlineTimeline: Scenario = {
  id: 'inline-timeline',
  title: 'Inline timeline playground',
  description:
    'Exercises the whole live-to-history timeline with expansive multi-step traces and single-step traces: ' +
    'Floating ideas → multi-step Q3 metrics audit → intermediate reply + file read → multi-step template/binding inspection, ' +
    'gadget creation, edits & validation → streaming inline reply → the turn’s waiting cards.',
  history: history([
    user('Can you pull our Q2 support baseline so we have something to compare Q3 against?'),
    agent({
      reasoning:
        'Check the prior Q2 report and SLA config first, grep for any measurement caveats noted in Q2, then run the metrics query to confirm the exact totals.',
      toolCalls: [timelineEarlierRead, timelineEarlierTargets, timelineEarlierGrep],
    }),
    observation({
      title: 'Q2 Support Metrics Board',
      description: 'Read summary counters and escalation breakdown for Q2 across platform and edge queues.',
      fields: [
        { label: 'Quarter', kind: 'inline', value: 'Q2 2026' },
        { label: 'Queues', kind: 'list', items: ['platform-core', 'edge-routing', 'billing-escalations'] },
      ],
    }),
    agent({
      reasoning: 'Run the summary query against the metrics service to cross-check the Q2 totals and SLA percentage.',
      toolCalls: [timelineEarlierQuery],
    }),
    agent({
      text:
        'Here is the Q2 baseline from `reports/q2-review.md` and the reporting service:\n\n' +
        '- **Total tickets:** 4,820 across platform and edge queues\n' +
        '- **Median time to close:** 3.6 days\n' +
        '- **SLA met:** 94.1% (target 95.0%)\n\n' +
        'Most of the SLA misses in Q2 clustered around cross-team escalations during the June rollout window.',
    }),
    user('Break that Q2 baseline down by region and note any caveats we should carry into Q3.'),
    agent({
      reasoning: 'Fetch the Q2 regional breakdown from the metrics service.',
      toolCalls: [timelineEarlierRegions],
    }),
    agent({
      text:
        'Regional split for Q2:\n\n' +
        '| Region | Tickets | Median close | Notes |\n' +
        '| --- | ---: | ---: | --- |\n' +
        '| NA | 2,140 | 3.4 days | Highest volume, fastest first response |\n' +
        '| EMEA | 1,690 | 3.7 days | Improved late in the quarter after triage rotation |\n' +
        '| APAC | 990 | 3.9 days | Longer handoffs for billing escalations |\n\n' +
        'Two caveats to keep consistent when we compare Q3:\n' +
        '1. **Duplicate merges** were excluded starting May 1, which trims raw ticket counts by ~3%.\n' +
        '2. **Weekend auto-replies** no longer stop the first-response clock, so wait times reflect real human replies.',
    }),
    user('Makes sense. Keep those caveats in mind, and let’s format the Q3 doc the same way as last quarter.'),
    agent({
      reasoning: 'Confirm the template conventions from reports/q2-review.md before moving on to Q3.',
      text:
        'Got it — I’ll keep the same section order (Executive summary, Regional breakdown, Escalation handoffs, and Next-quarter priorities) ' +
        'and note both measurement caveats at the top of the metrics table so the quarter-over-quarter numbers stay apples-to-apples.',
    }),
    user('Check our Q3 numbers and draft a Q3 platform review doc.'),
  ]),
  script: [
    ...turn(
      // Brief pause on "Floating ideas" before the first reasoning tokens arrive.
      delayFirst(timelineFirstThought, 1000),
      streamTool(timelineCheck),
      {
        message: agent({
          reasoning: 'First pull the Q3 ticket summary so the review has the exact numbers before creating the document.',
          toolCalls: [timelineCheck],
        }),
        delay: 280,
      },
      streamTool(timelineQ3Regions),
      {
        message: agent({
          reasoning: 'Break down Q3 by region and verify the schema and caveat flags match Q2 definitions.',
          toolCalls: [timelineQ3Regions, timelineReadSchema, timelineGrepCaveats],
        }),
        delay: 260,
      },
      {
        message: observation({
          title: 'Q3 Escalation Handoffs',
          description: 'Read Q3 cross-team escalation log to confirm where median close time improved.',
          fields: [
            { label: 'Escalations', kind: 'inline', value: '241 (-24% QoQ)' },
            { label: 'Top drivers', kind: 'list', items: ['KV cache invalidation', 'Zero Trust cert rotation', 'Billing seat sync'] },
          ],
        }),
        delay: 220,
      },
      // Text + tool call in the same step: the call stays below the streamed text before and after commit.
      streamText(
        'I pulled the Q3 metrics across all three regions and confirmed both Q2 measurement caveats are still active in the query pipeline. ' +
        'Next I’ll inspect the existing layout, styles, and quarterly template so the new review document matches the structure your team already uses.',
      ),
      streamTool(timelineRead),
      {
        message: agent({
          text:
            'I pulled the Q3 metrics across all three regions and confirmed both Q2 measurement caveats are still active in the query pipeline. ' +
            'Next I’ll inspect the existing layout, styles, and quarterly template so the new review document matches the structure your team already uses.',
          toolCalls: [timelineRead],
        }),
        delay: 300,
      },
      // Expansive multi-step authoring trace: read styles & template, inspect binding, create gadget, edit helper, write content, validate output.
      streamReasoning(
        'Check the report stylesheet, quarterly markdown template, and METRICS binding signature so the generated review doc follows every convention.',
      ),
      streamTool(timelineReadStyles),
      {
        message: agent({
          reasoning:
            'Check the report stylesheet, quarterly markdown template, and METRICS binding signature so the generated review doc follows every convention.',
          toolCalls: [timelineReadStyles, timelineReadTemplate, timelineInspectMetrics],
        }),
        delay: 260,
      },
      streamTool(createDoc, DOCUMENT),
      {
        message: agent({
          reasoning: 'Create the Q3 platform review document gadget and wire Q3 into the metrics formatter.',
          toolCalls: [createDoc],
        }),
        delay: 260,
      },
      { message: changes({ author: AGENT, createdGadgets: [{ gadgetId: 41, title: 'Q3 platform review', bindingName: 'REVIEW' }] }), delay: 180 },
      // Pause briefly after OutputCard arrives, then edit helper, write content.md, and validate the doc.
      delayFirst(streamTool(timelineEditMetricsHelper), 650),
      { message: agent({ toolCalls: [timelineEditMetricsHelper] }), delay: 220 },
      timelineWriteDoc,
      { message: agent({ toolCalls: [writeDoc] }), delay: 220 },
      streamTool(timelineValidateDoc),
      {
        message: agent({
          reasoning: 'Run a quick validation pass on content.md to confirm all four sections and both caveat notes are present.',
          toolCalls: [timelineValidateDoc],
        }),
        delay: 240,
      },
      // Final inline reply with bold, code, and bullets streaming word-by-word, followed by
      // several cards waiting on the user at the end of the turn.
      say(agent({
        text:
          'I’ve created **Q3 platform review** and populated `content.md` with the quarterly highlights, regional comparisons, and follow-up action items for the team to review before Friday’s checkpoint:\n\n' +
          '- **Ticket volume** is down **12%** quarter over quarter across both platform and edge support queues.\n' +
          '- **Median time to close** dropped to **3.2 days**, with the biggest improvement in escalation handoffs.\n\n' +
          'Before wrapping up, I’ve queued a batch of follow-ups alongside saving the doc: posting the summary to `#platform`, connecting Grafana and PagerDuty, sharing the doc with finance, and a few status checks.',
      })),
      {
        message: action({
          title: 'Post Q3 summary to #platform',
          description: 'Sends a brief Q3 platform highlights summary with a link to the new review doc.',
          awaitDecision: true,
          resource: { title: 'Slack · #platform', url: 'https://example.slack.com/archives/C0PLATFORM' },
          fields: [
            { label: 'Channel', kind: 'inline', value: '#platform' },
            { label: 'Message', kind: 'text', syntax: 'markdown', value: '**Q3 Platform Review** is ready — ticket volume down **12%** QoQ and median close time down to **3.2 days**.' },
          ],
        }),
        delay: 250,
      },
      {
        message: connectionRequest({
          vendorName: 'Grafana',
          resourceTitle: 'Grafana dashboard',
          reason: 'To overlay Q3 release markers onto the latency and ticket charts.',
          bindingName: 'DEPLOYS',
        }),
        delay: 200,
      },
      {
        message: webFetchRequest('https://www.cloudflarestatus.com/api/v2/summary.json'),
        delay: 200,
      },
      {
        message: action({
          title: 'Create an epic for the Q4 follow-ups',
          description: 'Opens an epic with the three follow-up items from the review.',
          awaitDecision: true,
          resource: { title: 'Jira · PLAT', url: 'https://example.atlassian.net/browse/PLAT' },
          fields: [
            { label: 'Project', kind: 'inline', value: 'PLAT' },
            { label: 'Summary', kind: 'text', syntax: 'markdown', value: 'Q4 follow-ups from the **Q3 platform review**' },
          ],
        }),
        delay: 160,
      },
      {
        message: action({
          title: 'Share “Q3 platform review” with finance',
          description: 'Gives the finance group view access to the review doc.',
          awaitDecision: true,
          resource: { title: 'Google Drive · Q3 platform review', url: 'https://drive.example.com/q3-platform-review' },
          fields: [{ label: 'Share with', kind: 'inline', value: 'finance@example.com (can view)' }],
        }),
        delay: 160,
      },
      {
        message: connectionRequest({
          vendorName: 'PagerDuty',
          resourceTitle: 'On-call schedule',
          reason: 'To line the escalation handoffs up with who was on call.',
          bindingName: 'ONCALL',
        }),
        delay: 160,
      },
      {
        message: webFetchRequest('https://status.example.com/api/v2/incidents.json'),
        delay: 160,
      },
      {
        message: action({
          title: 'Email the summary to the platform leads',
          description: 'Sends the highlights with a link to the review doc.',
          awaitDecision: true,
          resource: { title: 'Gmail · platform-leads@example.com', url: 'https://mail.example.com' },
          fields: [
            { label: 'To', kind: 'inline', value: 'platform-leads@example.com' },
            { label: 'Subject', kind: 'inline', value: 'Q3 platform review is ready' },
          ],
        }),
        delay: 160,
      },
      {
        message: action({
          title: 'Schedule the Q3 review walkthrough',
          description: 'Books 30 minutes with the platform leads on Friday.',
          awaitDecision: true,
          resource: { title: 'Calendar · Platform', url: 'https://calendar.example.com' },
          fields: [{ label: 'When', kind: 'inline', value: 'Friday, 10:00–10:30' }],
        }),
        delay: 160,
      },
    ),
    ...when('onSend', turn(
      say(agent({
        reasoning: 'Short direct follow-up with no tool calls to verify direct streaming handover.',
        text: 'Done — no extra tool calls needed for this follow-up. Notice how the reply streams straight inline and hands over cleanly.',
      })),
    )),
  ],
}

export const SCENARIOS: Scenario[] = [
  inlineTimeline,
  plain,
  wholeReply,
  liveView,
  dataView,
  toolRun,
  approval,
  restrictedApproval,
  observationHook,
  connection,
  output,
  docEdit,
  autoEdits,
  multiPhase,
  resourceCards,
  gadgetAsks,
  worktree,
  worktreePending,
  errors,
  outOfCredits,
  storageFull,
  sendRefused,
  workspaceRestart,
  connectionLost,
  sharedWorkspace,
  untrustedContent,
  steerSlash,
  longHistory,
  collaborator,
  agents,
  team,
]
