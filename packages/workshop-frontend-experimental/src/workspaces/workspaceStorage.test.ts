import { describe, expect, it } from 'vitest'
import { WORKSPACE_FILE_QUOTA_BYTES, WORKSPACE_STORAGE_WARNING_BYTES, WORKSPACE_TURN_QUOTA_BYTES } from '@gadgets/workshop-shared/api'
import { storageNotice, storageRefusal, storageUsed } from './workspaceStorage'

const GB = 1e9
const MIB = 1024 * 1024

const file = (name: string, size: number) => ({ name, size })

describe('storageNotice', () => {
  it('says how full the workspace is, as the workspace words it', () => {
    expect(storageUsed(7_440_000_000)).toBe('7.4 of 10 GB used')
    expect(storageNotice(7_440_000_000)).toMatchObject({ used: '7.4 of 10 GB used', fraction: 0.744 })
  })

  it('warns from where the workspace starts to say how much it stores, with nothing refused yet', () => {
    expect(storageNotice(WORKSPACE_STORAGE_WARNING_BYTES)).toMatchObject({
      level: 'filling',
      title: 'Storage is filling up',
      description: 'This workspace stores new files over 1 MB only while it stays within 8 GB.',
    })
    expect(storageNotice(WORKSPACE_FILE_QUOTA_BYTES - 1).level).toBe('filling')
  })

  it('says large files are refused from where they are', () => {
    const notice = storageNotice(WORKSPACE_FILE_QUOTA_BYTES)
    expect(notice).toMatchObject({ level: 'nearlyFull', title: 'Storage is nearly full' })
    expect(notice.description).toContain('can’t store new files over 1 MB')
    expect(notice.description).toContain('use another workspace')
    expect(storageNotice(WORKSPACE_TURN_QUOTA_BYTES - 1).level).toBe('nearlyFull')
  })

  it('says agents cannot run from where turns are refused, and the way on', () => {
    const notice = storageNotice(WORKSPACE_TURN_QUOTA_BYTES)
    expect(notice).toMatchObject({ level: 'full', title: 'Storage is full' })
    expect(notice.description).toContain('Agents can’t run')
    expect(notice.description).toContain('use another workspace')
  })

  it('never measures more than full', () => {
    expect(storageNotice(10.4 * GB).fraction).toBe(1)
  })
})

describe('storageRefusal', () => {
  it('refuses nothing for a workspace that has not said how much it stores', () => {
    expect(storageRefusal(undefined, [file('video.mp4', 90 * MIB)])).toBeUndefined()
  })

  it('refuses a file over 1 MiB that would take the workspace past what it stores large files within', () => {
    expect(storageRefusal(8.2 * GB, [file('report.pdf', 6 * MIB)])).toBe(
      'There isn’t room in this workspace for report.pdf: its storage is nearly full (8.2 of 10 GB used). Send your message without it, or use another workspace.',
    )
    // Short of the quota itself, but not with the file.
    expect(storageRefusal(WORKSPACE_FILE_QUOTA_BYTES - 50 * MIB, [file('video.mp4', 90 * MIB)])).toContain('video.mp4')
    expect(storageRefusal(WORKSPACE_FILE_QUOTA_BYTES - 50 * MIB, [file('photo.jpg', 4 * MIB)])).toBeUndefined()
  })

  it('takes a small file however full the workspace is, as the workspace does', () => {
    expect(storageRefusal(9.9 * GB, [file('notes.txt', MIB)])).toBeUndefined()
    expect(storageRefusal(9.9 * GB, [])).toBeUndefined()
  })

  it('does not say to send without the file where the workspace is too full for an agent to answer', () => {
    expect(storageRefusal(WORKSPACE_TURN_QUOTA_BYTES + 0.1 * GB, [file('scans.pdf', 3 * MIB)])).toBe(
      'There isn’t room in this workspace for scans.pdf: its storage is full (9.6 of 10 GB used). To keep working, use another workspace.',
    )
  })

  it('counts the files there is no room for, where there are several, and names one with no name', () => {
    expect(storageRefusal(8.2 * GB, [file('a.pdf', 2 * MIB), file('notes.txt', 10), file('b.pdf', 3 * MIB)])).toBe(
      'There isn’t room in this workspace for 2 of these files: its storage is nearly full (8.2 of 10 GB used). Send your message without them, or use another workspace.',
    )
    expect(storageRefusal(8.2 * GB, [file('', 2 * MIB)])).toContain('for this file:')
  })
})
