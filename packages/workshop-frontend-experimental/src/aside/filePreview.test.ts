import { describe, expect, it } from 'vitest'
import { decodeText, previewOf, TEXT_SHOWN } from './filePreview'

const text = (value: string) => new TextEncoder().encode(value)
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PDF = text('%PDF-1.7\n')

describe('previewOf', () => {
  it('shows images, PDFs, audio and video as the browser does', () => {
    expect(previewOf({ name: 'a.png', mimeType: 'image/png' }, PNG)).toEqual({ kind: 'image', type: 'image/png' })
    expect(previewOf({ name: 'a.pdf', mimeType: 'application/pdf' }, PDF)).toEqual({ kind: 'pdf' })
    expect(previewOf({ name: 'a.wav', mimeType: 'audio/wav' }, new Uint8Array(4))).toEqual({ kind: 'audio', type: 'audio/wav' })
    expect(previewOf({ name: 'a.mp4', mimeType: 'video/mp4' }, new Uint8Array(4))).toEqual({ kind: 'video', type: 'video/mp4' })
  })

  it('shows text, code and Markdown as text', () => {
    expect(previewOf({ name: 'notes.txt', mimeType: 'text/plain' }, text('hi'))).toEqual({ kind: 'text', text: 'hi' })
    expect(previewOf({ name: 'a.ts', mimeType: '' }, text('let a'))).toEqual({ kind: 'text', text: 'let a' })
    expect(previewOf({ name: 'README.md', mimeType: 'text/plain' }, text('# Hi'))).toEqual({ kind: 'markdown', text: '# Hi' })
  })

  it('draws Word, PowerPoint and Excel files and CSVs with its own previewers, but not the older binary Office files', () => {
    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04])
    expect(previewOf({ name: 'brief.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }, zip)).toEqual({ kind: 'document' })
    expect(previewOf({ name: 'deck.pptx', mimeType: 'application/octet-stream' }, zip)).toEqual({ kind: 'slides' })
    expect(previewOf({ name: 'budget.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }, zip)).toEqual({ kind: 'workbook' })
    expect(previewOf({ name: 'a.csv', mimeType: 'text/csv' }, text('a,b'))).toEqual({ kind: 'delimited' })
    expect(previewOf({ name: 'a.tsv', mimeType: 'text/plain' }, text('a\tb'))).toEqual({ kind: 'delimited' })
    expect(previewOf({ name: 'old.doc', mimeType: 'application/msword' }, new Uint8Array(4))).toEqual({ kind: 'none' })
  })

  it('shows a page as its text, never running it', () => {
    expect(previewOf({ name: 'a.html', mimeType: 'text/html' }, text('<script>1</script>'))).toEqual({ kind: 'text', text: '<script>1</script>' })
  })

  it('shows an SVG as an image, typed as one whatever it said, and as its text when it is not one', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(document.domain)</script></svg>'
    const image = { kind: 'image', type: 'image/svg+xml' }
    expect(previewOf({ name: 'logo.svg', mimeType: 'image/svg+xml' }, text(svg))).toEqual(image)
    expect(previewOf({ name: 'logo.svg', mimeType: '' }, text(svg))).toEqual(image)
    expect(previewOf({ name: 'logo', mimeType: 'IMAGE/SVG+XML; charset=utf-8' }, text(svg))).toEqual(image)
    expect(previewOf({ name: 'logo.svg', mimeType: 'application/xml' }, text(svg))).toEqual(image)
    // Not an SVG, whatever it says: a page is never typed as an image.
    expect(previewOf({ name: 'logo.svg', mimeType: 'image/svg+xml' }, text('<html><script>1</script></html>'))).toEqual({ kind: 'text', text: '<html><script>1</script></html>' })
    expect(previewOf({ name: 'logo.svg', mimeType: 'image/svg+xml' }, PNG)).toEqual({ kind: 'image', type: 'image/png' })
  })

  it('shows only raster images as images, going by the bytes for any other kind of image', () => {
    const AVIF = Uint8Array.from([0, 0, 0, 0x1c, ...text('ftypavif')])
    for (const type of ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']) {
      expect(previewOf({ name: 'a', mimeType: type }, PNG)).toEqual({ kind: 'image', type })
    }
    expect(previewOf({ name: 'a.heic', mimeType: 'image/heic' }, PNG)).toEqual({ kind: 'image', type: 'image/png' })
    expect(previewOf({ name: 'a.avif', mimeType: 'image/x-avif' }, AVIF)).toEqual({ kind: 'image', type: 'image/avif' })
    expect(previewOf({ name: 'a.bmp', mimeType: 'image/bmp' }, new Uint8Array([0x42, 0x4d, 0, 0xff]))).toEqual({ kind: 'none' })
  })

  it('goes by the bytes for a file that does not say what it is', () => {
    expect(previewOf({ name: 'File', mimeType: '' }, PNG)).toEqual({ kind: 'image', type: 'image/png' })
    expect(previewOf({ name: 'File', mimeType: 'application/octet-stream' }, PDF)).toEqual({ kind: 'pdf' })
    expect(previewOf({ name: 'File', mimeType: '' }, text('plain'))).toEqual({ kind: 'text', text: 'plain' })
    expect(previewOf({ name: 'File', mimeType: '' }, new Uint8Array([0, 1, 2]))).toEqual({ kind: 'none' })
  })

  it('does not show what it cannot, or what is not what it says', () => {
    expect(previewOf({ name: 'a.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }, new Uint8Array(4))).toEqual({ kind: 'none' })
    expect(previewOf({ name: 'a.pdf', mimeType: 'application/pdf' }, text('<html>'))).toEqual({ kind: 'none' })
  })
})

describe('decodeText', () => {
  it('reads UTF-8, and nothing that is binary', () => {
    expect(decodeText(text('héllo'))).toBe('héllo')
    expect(decodeText(new Uint8Array([0xff, 0xfe]))).toBeUndefined()
    expect(decodeText(new Uint8Array([0x61, 0x00]))).toBeUndefined()
  })
})

describe('previewOf, for text too long to lay out whole', () => {
  it('shows text up to the limit whole', () => {
    const whole = 'a'.repeat(TEXT_SHOWN - 1) + '\n'
    expect(previewOf({ name: 'a.txt', mimeType: 'text/plain' }, text(whole))).toEqual({ kind: 'text', text: whole })
  })

  it('shows only the beginning of a longer one, to its last whole line, and says how much of how much', () => {
    const line = '<tr><td>a row</td></tr>\n'
    const page = line.repeat(Math.ceil((TEXT_SHOWN * 3) / line.length))
    const shown = previewOf({ name: 'export.html', mimeType: 'text/html' }, text(page))
    expect(shown.kind).toBe('text')
    if (shown.kind !== 'text') return
    expect(shown.text.endsWith('</tr>\n')).toBe(true)
    expect(shown.text.length % line.length).toBe(0)
    expect(shown.cut).toEqual({ shown: shown.text.length, size: page.length })
  })

  it('never cuts a character in two, even on one long line', () => {
    const shown = previewOf({ name: 'a.txt', mimeType: 'text/plain' }, text('é'.repeat(TEXT_SHOWN)))
    expect(shown.kind === 'text' && shown.text).toBe('é'.repeat(TEXT_SHOWN / 2))
  })

  it('shows Markdown that long as its text, as it cannot be read cut short', () => {
    const shown = previewOf({ name: 'notes.md', mimeType: 'text/markdown' }, text('# Notes\n'.repeat(TEXT_SHOWN / 4)))
    expect(shown.kind).toBe('text')
  })

  it('still tells a long binary file from text', () => {
    const bytes = new Uint8Array(TEXT_SHOWN * 2).fill(0x61)
    bytes[TEXT_SHOWN + 5] = 0
    expect(previewOf({ name: 'a.txt', mimeType: 'text/plain' }, bytes)).toEqual({ kind: 'none' })
  })
})
