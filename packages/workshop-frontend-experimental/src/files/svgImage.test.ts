import { describe, expect, it } from 'vitest'
import { isSvgImage, looksLikeSvg, startsAsSvg, svgDataUrl } from './svgImage'

// `text` as UTF-16 with its byte order mark first.
const utf16 = (text: string, littleEndian: boolean) => {
  const bytes = new Uint8Array(2 + text.length * 2)
  const view = new DataView(bytes.buffer)
  view.setUint16(0, 0xfeff, littleEndian)
  for (let i = 0; i < text.length; i++) view.setUint16(2 + i * 2, text.charCodeAt(i), littleEndian)
  return bytes
}

describe('isSvgImage', () => {
  it('is what says it is an SVG, or is named one and says no other kind of image', () => {
    expect(isSvgImage({ name: 'a', type: 'image/svg+xml' })).toBe(true)
    expect(isSvgImage({ name: 'a', type: 'IMAGE/SVG+XML; charset=utf-8' })).toBe(true)
    expect(isSvgImage({ name: 'logo.SVG', type: '' })).toBe(true)
    expect(isSvgImage({ name: 'logo.svg', type: 'application/octet-stream' })).toBe(true)
    expect(isSvgImage({ name: 'logo.svg', type: 'image/png' })).toBe(false)
    expect(isSvgImage({ name: 'page.html', type: 'text/html' })).toBe(false)
    expect(isSvgImage({ name: 'a', type: '' })).toBe(false)
  })
})

describe('looksLikeSvg', () => {
  it('is text with an svg element in it', () => {
    expect(looksLikeSvg('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>')).toBe(true)
    expect(looksLikeSvg('<SVG>')).toBe(true)
    expect(looksLikeSvg('<html><body>hi</body></html>')).toBe(false)
    expect(looksLikeSvg('<svgfoo>')).toBe(false)
  })
})

describe('startsAsSvg', () => {
  it('finds the svg element after what XML puts before it, and nothing in what is cut short or of another kind', () => {
    expect(startsAsSvg(' \ufeff<?xml version="1.0"?>\n' + '<!-- comment -->'.repeat(100) + '<svg>')).toBe(true)
    expect(startsAsSvg('<!--'.repeat(100) + '-->'.repeat(100))).toBe(false)
    expect(startsAsSvg('<!-- incomplete <svg>')).toBe(false)
    expect(startsAsSvg('<?xml incomplete <svg>')).toBe(false)
    expect(startsAsSvg('<svg-script>')).toBe(false)
    expect(startsAsSvg('\u0089PNG\r\n')).toBe(false)
  })

  it('reads past a DOCTYPE without stopping inside its quoted names or its internal subset', () => {
    expect(startsAsSvg('<?xml version="1.0"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" ' +
      '"http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg>')).toBe(true)
    expect(startsAsSvg('<!DOCTYPE svg SYSTEM "path>name"><svg>')).toBe(true)
    expect(startsAsSvg('<!-- before --><!DOCTYPE svg [<!ENTITY label "a>b">]><!-- after --><svg>')).toBe(true)
    expect(startsAsSvg('<!DOCTYPE svg [<!-- ]> --><!ENTITY label "a>b">]><svg>')).toBe(true)
    expect(startsAsSvg('<!DOCTYPE svg SYSTEM "incomplete <svg>')).toBe(false)
    expect(startsAsSvg('<!DOCTYPE svg [<!ENTITY label "<svg>">')).toBe(false)
    expect(startsAsSvg('<!DOCTYPE html><html>')).toBe(false)
  })

  it('reads the first bytes as the text they are, in whichever encoding their mark says', () => {
    expect(startsAsSvg(new TextEncoder().encode('<s:svg xmlns:s="http://www.w3.org/2000/svg"/>'))).toBe(true)
    expect(startsAsSvg(utf16('<svg/>', true))).toBe(true)
    expect(startsAsSvg(utf16('<svg/>', false))).toBe(true)
    expect(startsAsSvg(Uint8Array.of(0x89, 0x50, 0x4e, 0x47))).toBe(false)
  })

  it('stands on its own, as a frame runs it from its text', () => {
    const run = new Function(`return (${startsAsSvg.toString()})`)() as typeof startsAsSvg
    expect(run('<?xml version="1.0"?><svg>')).toBe(true)
    expect(run('<html>')).toBe(false)
  })
})

describe('svgDataUrl', () => {
  it('carries the bytes as they are, typed as an SVG', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>héllo</text></svg>'
    const url = svgDataUrl(new TextEncoder().encode(svg))
    expect(url.startsWith('data:image/svg+xml;base64,')).toBe(true)
    const bytes = Uint8Array.from(atob(url.slice(url.indexOf(',') + 1)), (char) => char.charCodeAt(0))
    expect(new TextDecoder().decode(bytes)).toBe(svg)
  })

  it('carries a file larger than one call can take', () => {
    const bytes = new Uint8Array(200_000).fill(0x41)
    expect(atob(svgDataUrl(bytes).split(',')[1])).toHaveLength(200_000)
  })
})
