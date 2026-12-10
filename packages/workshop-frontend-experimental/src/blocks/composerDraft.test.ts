import { describe, expect, it } from 'vitest'
import type { ComposerCommand } from './composerCommand'
import type { ComposerConnection } from './ComposerConnectionLines'
import {
  appendedText, draftAfterSent, draftAllowed, draftCommand, draftConnections, draftFocus, draftFormat, draftFromKept, draftIsEmpty, draftOf, draftPills, draftWords, focusLabel, keptDraftOf, menuOpenerAt,
  pillLabel, pillText, sameFocus, withoutPill,
  withLinkForWords, withoutWordsAt, withPill, withPillForWords, wordsAround, type DraftDocument, type DraftFocus, type DraftFormat, type DraftLinkPill, type DraftPill,
} from './composerDraft'

const brief: ComposerCommand = { key: 'brief', name: 'meeting-brief', title: 'Meeting Brief', description: 'Before a meeting.', kind: 'skill' }
const plan: ComposerConnection = { key: 'plan', title: 'Q3 plan', kind: 'Google Doc', service: { name: 'Google' } }
const repo: ComposerConnection = { key: 'repo', title: 'cloudflare/gadgets', kind: 'Repository', service: { name: 'GitHub' } }
const document: DraftFormat = { noun: 'Document', icon: 'fileText' }

const command = (data: ComposerCommand, id = `command-${data.key}`): DraftPill => ({ type: 'item', id, itemType: 'command', data })
const connection = (data: ComposerConnection, id = `connection-${data.key}`): DraftPill => ({ type: 'item', id, itemType: 'connection', data })
const format = (data: DraftFormat, id = 'format'): DraftPill => ({ type: 'item', id, itemType: 'format', data })
const linkPill = (url: string, id = `link-${url}`): DraftLinkPill => ({ type: 'item', id, itemType: 'link', data: { url } })
const focus = (data: DraftFocus, id = 'focus'): DraftPill => ({ type: 'item', id, itemType: 'focus', data })
const at = (position: number) => ({ anchor: position, focus: position })

describe('what a draft holds', () => {
  const draft: DraftDocument = [format(document), command(brief), connection(plan), connection(repo), 'compare them']

  it('is its skill, its format and its connections, in the order they were added', () => {
    expect(draftPills(draft)).toHaveLength(4)
    expect(draftCommand(draft)?.data).toBe(brief)
    expect(draftFormat(draft)?.data).toBe(document)
    expect(draftConnections(draft)).toEqual([plan, repo])
    expect(draftCommand(['only words'])).toBeUndefined()
  })

  it('is said apart from its words, which are what is written after it', () => {
    expect(draftWords(draft)).toBe('compare them')
    expect(draftWords([command(brief), '  for Tuesday  '])).toBe('for Tuesday')
    expect(draftWords([connection(plan)])).toBe('')
  })
})

describe('draftAllowed', () => {
  it('has the pills at the start, ahead of the words', () => {
    expect(draftAllowed([command(brief), connection(plan), 'words'])).toBe(true)
    expect(draftAllowed(['only words'])).toBe(true)
    expect(draftAllowed([])).toBe(true)
    // Nothing is written ahead of a pill, or between two.
    expect(draftAllowed(['words ', connection(plan)])).toBe(false)
    expect(draftAllowed([command(brief), ' ', connection(plan), 'words'])).toBe(false)
    expect(draftAllowed([command(brief), 'see ', connection(plan), ' now'])).toBe(false)
  })

  it('has one skill, one format, and each connection once', () => {
    expect(draftAllowed([command(brief, 'a'), command(brief, 'b')])).toBe(false)
    expect(draftAllowed([format(document, 'a'), format(document, 'b')])).toBe(false)
    expect(draftAllowed([connection(plan, 'a'), connection(plan, 'b')])).toBe(false)
    expect(draftAllowed([connection(plan), connection(repo)])).toBe(true)
  })
})

describe('withPill', () => {
  it('adds the pill after those the draft has, ahead of its words', () => {
    expect(withPill(['one two'], command(brief)).draft).toEqual([command(brief), 'one two'])
    expect(withPill([command(brief), 'one two'], connection(plan)).draft).toEqual([command(brief), connection(plan), 'one two'])
    expect(withPill([], connection(plan)).draft).toEqual([connection(plan)])
  })

  it('keeps the cursor in the words where it was', () => {
    const { move } = withPill([command(brief), 'one two'], connection(plan))
    expect(move(4)).toBe(5)
    expect(move(8)).toBe(9)
    // A place among the pills, where the cursor cannot be, is the start of the words.
    expect(move(0)).toBe(2)
  })

  it('takes the place of the pill it stands in for, where that one was', () => {
    const sheet = format({ noun: 'Spreadsheet', icon: 'table' }, 'sheet')
    const { draft, move } = withPill([format(document), connection(plan), 'make it short'], sheet, 'format')
    expect(draft).toEqual([sheet, connection(plan), 'make it short'])
    expect(move(6)).toBe(6)
    // One the draft does not have is only added.
    expect(withPill([connection(plan)], sheet, 'gone').draft).toEqual([connection(plan), sheet])
  })
})

describe('withoutPill', () => {
  it('takes the pill off, and says where the cursor then is', () => {
    const { draft, move } = withoutPill([format(document), connection(plan), 'make it short'], 'format')
    expect(draft).toEqual([connection(plan), 'make it short'])
    expect(move(6)).toBe(5)
    expect(move(1)).toBe(1)
  })

  it('leaves a draft that does not have it as it was', () => {
    const { draft, move } = withoutPill(['as it was'], 'format')
    expect(draft).toEqual(['as it was'])
    expect(move(5)).toBe(5)
  })
})

describe('withPillForWords', () => {
  const link = 'https://a.example/x'

  it('adds the pill at the start and leaves the words where they were written', () => {
    expect(withPillForWords([command(brief), `see ${link} now`], connection(plan), link)?.draft).toEqual([command(brief), connection(plan), `see ${link} now`])
    expect(withPillForWords([`see `, linkPill(link), ' now'], connection(plan), link)?.draft).toEqual([connection(plan), 'see ', linkPill(link), ' now'])
  })

  it('keeps each link where it was said, whichever was made a connection first', () => {
    const other = 'https://b.example/y'
    const written: DraftDocument = ['Compare ', linkPill(link), ' with ', linkPill(other)]
    const both = withPillForWords(withPillForWords(written, connection(repo), other)!.draft, connection(plan), link)!.draft
    expect(draftConnections(both)).toEqual([repo, plan])
    expect(draftWords(both)).toBe(`Compare ${link} with ${other}`)
  })

  it('keeps the cursor with the words it was in', () => {
    const { move } = withPillForWords([command(brief), `see ${link} now`], connection(plan), link)!
    expect(move(3)).toBe(4)
    expect(move(28)).toBe(29)
    // Ahead of the pills, it is at the start of the words.
    expect(move(0)).toBe(2)
  })

  it('is nothing where the words are not there', () => {
    expect(withPillForWords(['see it now'], connection(plan), link)).toBeUndefined()
  })

  it('finds them where they are by themselves, not where they start longer ones', () => {
    expect(withPillForWords([`${link}2 and ${link}`], connection(plan), link)?.draft).toEqual([connection(plan), `${link}2 and ${link}`])
    expect(withPillForWords([`${link}2`], connection(plan), link)).toBeUndefined()
  })
})

describe('draftAfterSent', () => {
  const sent: DraftDocument = [format(document), command(brief), connection(plan), 'compare them']

  it('keeps the format the draft starts with, and nothing else that went', () => {
    expect(draftAfterSent(sent, sent)).toEqual([format(document)])
    expect(draftAfterSent(['hello'], ['hello'])).toEqual([])
    // As its editor has it, which is never the very draft that was sent.
    expect(draftAfterSent([...sent], sent)).toEqual([format(document)])
  })

  it('keeps what the draft was given while the message was on its way', () => {
    expect(draftAfterSent([format(document), command(brief), connection(plan), connection(repo), 'compare them'], sent)).toEqual([format(document), connection(repo)])
    expect(draftAfterSent([format({ noun: 'Report', icon: 'fileText' }, 'other'), 'hello'], ['hello'])).toEqual([format({ noun: 'Report', icon: 'fileText' }, 'other')])
  })

  it('leaves a draft whose words are no longer the ones that went', () => {
    expect(draftAfterSent([format(document), 'compare them\n\nand the one that waited'], sent)).toBeUndefined()
  })
})

const typed = (text: string) => menuOpenerAt(text, text.length)

describe('menuOpenerAt', () => {
  it('is a slash or an at sign that starts a word', () => {
    expect(typed('/')).toBe('/')
    expect(typed('@')).toBe('@')
    expect(typed('use /')).toBe('/')
    expect(typed('ask\n@')).toBe('@')
    // With words after it, as long as it is not up against them.
    expect(menuOpenerAt('use / for it', 5)).toBe('/')
  })

  it('is not one in the middle of a word, nor one with a word up against it', () => {
    expect(typed('and/')).toBeUndefined()
    expect(typed('ada@')).toBeUndefined()
    expect(typed('https://')).toBeUndefined()
    expect(menuOpenerAt('use /path', 5)).toBeUndefined()
    expect(typed('use #')).toBeUndefined()
    expect(menuOpenerAt('', 0)).toBeUndefined()
  })
})

describe('withoutWordsAt', () => {
  it('takes out what was written there, closing up the space it leaves', () => {
    expect(withoutWordsAt([command(brief), 'use / for it'], 5, '/')?.draft).toEqual([command(brief), 'use for it'])
    expect(withoutWordsAt(['/'], 0, '/')?.draft).toEqual([])
    expect(withoutWordsAt(['ask @'], 4, '@')?.draft).toEqual(['ask '])
    expect(withoutWordsAt(['use / for it'], 4, '/')?.move(12)).toBe(10)
  })

  it('is nothing where that is not what is there any more', () => {
    expect(withoutWordsAt(['use it'], 4, '/')).toBeUndefined()
    expect(withoutWordsAt([command(brief), '/'], 0, '/')).toBeUndefined()
  })
})

describe('draftOf', () => {
  it('opens with the format, then the skill, then the words', () => {
    let made = 0
    const draft = draftOf({ text: 'for Tuesday', command: brief, format: document }, () => `pill-${(made += 1)}`)
    expect(draft).toEqual([format(document, 'pill-1'), command(brief, 'pill-2'), 'for Tuesday'])
    expect(draftOf({}, () => 'unused')).toEqual([])
  })
})

describe('wordsAround', () => {
  it('reads the words and how far into them the cursor is, past the pills', () => {
    expect(wordsAround([command(brief), connection(plan), 'see it now'], 6)).toEqual({ text: 'see it now', offset: 4 })
    expect(wordsAround(['see it now'], 3)).toEqual({ text: 'see it now', offset: 3 })
    expect(wordsAround([connection(plan)], 1)).toEqual({ text: '', offset: 0 })
  })
})

describe('appendedText', () => {
  it('adds a paragraph after what is there, in place of the space it ended with', () => {
    expect(appendedText(['so far  '], 'the logs')).toEqual({ range: { anchor: 6, focus: 8 }, replacement: ['\n\nthe logs'] })
    expect(appendedText([connection(plan), 'so far'], 'the logs')).toEqual({ range: at(7), replacement: ['\n\nthe logs'] })
  })

  it('is all the words of a draft that had none, after its pills', () => {
    expect(appendedText([], 'the logs')).toEqual({ range: at(0), replacement: ['the logs'] })
    expect(appendedText(['  '], 'the logs')).toEqual({ range: { anchor: 0, focus: 2 }, replacement: ['the logs'] })
    expect(appendedText([connection(plan)], 'the logs')).toEqual({ range: at(1), replacement: ['the logs'] })
  })
})

describe('links among the words', () => {
  const site = linkPill('https://www.google.com')
  const doc = linkPill('https://docs.google.com/document/d/q3/edit')

  it('are a pill where the link was written, with the cursor kept after it', () => {
    const draft: DraftDocument = [command(brief), 'see https://www.google.com and more']
    const change = withLinkForWords(draft, site)!
    expect(change.draft).toEqual([command(brief), 'see ', site, ' and more'])
    expect(change.move(1 + 'see https://www.google.com '.length)).toBe(1 + 'see '.length + 2)
    expect(change.move(3)).toBe(3)
    expect(withLinkForWords(['see https://www.google.com/maps'], site)).toBeUndefined()
  })

  it('have a space after them where they end the words, with the cursor after it, as one pasted at the end does', () => {
    const change = withLinkForWords(['see https://www.google.com'], site)!
    expect(change.draft).toEqual(['see ', site, ' '])
    expect(change.move('see https://www.google.com'.length)).toBe('see '.length + 2)
  })

  it('are sent apart from a word written straight after them, as they are drawn', () => {
    expect(draftWords(['what is ', site, 'this'])).toBe('what is https://www.google.com this')
    expect(draftWords([site, doc])).toBe('https://www.google.com https://docs.google.com/document/d/q3/edit')
    expect(draftWords(['see ', site, ', then ', doc, '.'])).toBe('see https://www.google.com, then https://docs.google.com/document/d/q3/edit.')
  })

  it('go with the words as they were written, and do not count as the pills at the start', () => {
    const draft: DraftDocument = [connection(plan), 'see ', site, ' and ', doc]
    expect(draftWords(draft)).toBe('see https://www.google.com and https://docs.google.com/document/d/q3/edit')
    expect(draftPills(draft)).toEqual([connection(plan)])
    expect(draftAllowed(draft)).toBe(true)
    expect(draftAllowed([site, connection(plan)])).toBe(false)
    expect(wordsAround(draft, 4)).toEqual({ text: 'see \uFFFC and \uFFFC', offset: 3 })
  })

  it('stay where they are as pills come and go, and as words are cut round them', () => {
    const draft: DraftDocument = ['see ', site, ' and ', doc, ' /']
    expect(withPill(draft, command(brief)).draft).toEqual([command(brief), 'see ', site, ' and ', doc, ' /'])
    expect(withoutWordsAt(draft, 12, '/')?.draft).toEqual(['see ', site, ' and ', doc, ' '])
  })

  it('stay where they are written when one is made a connection, which joins the pills at the start', () => {
    const draft: DraftDocument = ['see ', site, ' and ', doc, ' today']
    expect(withPillForWords(draft, connection(plan), doc.data.url)?.draft).toEqual([connection(plan), ...draft])
  })
})

// Names each pill as the editor would, apart from what the draft that was kept called them.
const ids = () => {
  let made = 0
  return () => `kept-${(made += 1)}`
}
// A draft as it comes back from where it is kept.
const stored = (draft: DraftDocument) => JSON.parse(JSON.stringify(keptDraftOf(draft))) as unknown

describe('a draft kept between visits', () => {
  const site = linkPill('https://www.google.com')

  it('is had back with its words, its links where they were written, its skill and its format', () => {
    const draft: DraftDocument = [format(document), command(brief), 'compare ', site, ' with this']
    expect(draftFromKept(stored(draft), ids())).toEqual([
      format(document, 'kept-1'), command(brief, 'kept-2'), 'compare ', linkPill(site.data.url, 'kept-3'), ' with this',
    ])
    expect(draftFromKept(stored(['  a line\n\nand another ']), ids())).toEqual(['  a line\n\nand another '])
  })

  it('is had back without its connections, which were made for the page that had it', () => {
    const draft: DraftDocument = [connection(plan), command(brief), connection(repo), 'read ', site]
    const back = draftFromKept(stored(draft), ids())!
    expect(draftConnections(back)).toEqual([])
    expect(draftCommand(back)?.data).toEqual(brief)
    // The link one was made from is still written where it was.
    expect(draftWords(back)).toBe('read https://www.google.com')
    expect(draftAllowed(back)).toBe(true)
  })

  it('keeps nothing of a draft with nothing in it that is kept', () => {
    expect(keptDraftOf([])).toBeUndefined()
    expect(keptDraftOf(['  \n '])).toBeUndefined()
    expect(keptDraftOf([connection(plan)])).toBeUndefined()
    expect(keptDraftOf([connection(plan), ' '])).toBeUndefined()
    // A skill or a format alone is something to send.
    expect(keptDraftOf([command(brief)])).toEqual([{ type: 'command', data: brief }])
    expect(keptDraftOf([format(document)])).toEqual([{ type: 'format', data: document }])
  })

  it('starts with what whoever has the composer says it does, in place of the format it was kept with', () => {
    const slides: DraftFormat = { noun: 'Slides', icon: 'presentation' }
    expect(draftFromKept(stored([format(document), 'for Tuesday']), ids(), slides)).toEqual([format(slides, 'kept-1'), 'for Tuesday'])
    expect(draftFromKept(stored(['for Tuesday']), ids(), slides)).toEqual([format(slides, 'kept-1'), 'for Tuesday'])
  })

  it('is read as anything may be there: what is not a draft is none, and what a draft cannot hold is left out', () => {
    expect(draftFromKept(undefined, ids())).toBeUndefined()
    expect(draftFromKept('hello', ids())).toBeUndefined()
    expect(draftFromKept({ text: 'hello' }, ids())).toBeUndefined()
    expect(draftFromKept([], ids())).toBeUndefined()
    expect(draftFromKept(['', '  '], ids())).toBeUndefined()
    expect(draftFromKept([
      { type: 'command', data: { ...brief, kind: 'macro' } },
      { type: 'command', data: null },
      { type: 'format', data: { noun: 'Document', icon: 'not-an-icon' } },
      { type: 'format', data: { noun: '', icon: 'fileText' } },
      { type: 'connection', data: plan },
      { type: 'link', data: { url: 'javascript:alert(1)' } },
      { type: 'link' },
      7,
      null,
      'only this',
    ], ids())).toEqual(['only this'])
  })

  it('has one skill and one format, ahead of the words, however it was kept', () => {
    const other: ComposerCommand = { ...brief, key: 'other', name: 'other', title: 'Other' }
    const back = draftFromKept(['first ', { type: 'command', data: brief }, { type: 'format', data: document }, { type: 'command', data: other }, 'then'], ids())!
    expect(draftAllowed(back)).toBe(true)
    expect(draftCommand(back)?.data).toEqual(brief)
    expect(draftFormat(back)?.data).toEqual(document)
    expect(draftWords(back)).toBe('first then')
  })
})

describe('what the viewer is looking at', () => {
  const budget: DraftFocus = { offer: 1, gadgetId: 7, title: 'Budget' }
  const cell: DraftFocus = { offer: 2, gadgetId: 7, title: 'Budget', spot: { anchor: 'cell/B7', label: 'Q3 › cell B7', context: 'Net revenue: 1,204,331' } }

  it('is a pill at the start with the others, one at most', () => {
    const draft: DraftDocument = [connection(plan), focus(cell), 'why is this so low?']
    expect(draftFocus(draft)?.data).toBe(cell)
    expect(draftFocus(['only words'])).toBeUndefined()
    expect(draftWords(draft)).toBe('why is this so low?')
    expect(draftAllowed(draft)).toBe(true)
    expect(draftAllowed([focus(budget, 'a'), focus(cell, 'b')])).toBe(false)
    expect(draftAllowed(['words ', focus(cell)])).toBe(false)
  })

  it('is called by its gadget, and by the spot in it where its page said one', () => {
    expect(focusLabel(budget)).toBe('Budget')
    expect(focusLabel(cell)).toBe('Budget › Q3 › cell B7')
    expect(pillText({ itemType: 'focus', data: cell })).toBe('Budget › Q3 › cell B7')
    expect(pillLabel({ itemType: 'focus', data: budget })).toBe('Viewing: Budget')
  })

  it('is told from another by all it says, to the message and on its pill', () => {
    expect(sameFocus(cell, { ...cell, spot: { ...cell.spot! } })).toBe(true)
    expect(sameFocus(cell, { ...cell, offer: 3 })).toBe(false)
    expect(sameFocus(cell, { ...cell, title: 'Budget 2027' })).toBe(false)
    expect(sameFocus(cell, { ...cell, spot: { ...cell.spot!, context: 'Net revenue: 1,300,000' } })).toBe(false)
    expect(sameFocus(cell, budget)).toBe(false)
  })

  it('is not put in a draft, which with it alone is still empty', () => {
    expect(draftIsEmpty([focus(cell)])).toBe(true)
    expect(draftIsEmpty([focus(cell), '  '])).toBe(true)
    expect(draftIsEmpty([focus(cell), 'this'])).toBe(false)
    expect(draftIsEmpty([connection(plan)])).toBe(false)
  })

  it('is not kept with a draft between visits: the page that shows the gadget again offers it afresh', () => {
    expect(keptDraftOf([focus(cell), 'why is this so low?'])).toEqual(['why is this so low?'])
    expect(keptDraftOf([focus(cell)])).toBeUndefined()
    // Nor read from one, whatever was kept.
    expect(draftFromKept([{ type: 'focus', data: cell }, 'why is this so low?'], () => 'id')).toEqual(['why is this so low?'])
  })

  it('goes with the message it was sent with', () => {
    const sent: DraftDocument = [focus(cell), 'why is this so low?']
    expect(draftAfterSent(sent, sent)).toEqual([])
    // One offered while the message was on its way is the next message's.
    expect(draftAfterSent([focus(budget, 'next'), 'why is this so low?'], sent)).toEqual([focus(budget, 'next')])
  })
})
