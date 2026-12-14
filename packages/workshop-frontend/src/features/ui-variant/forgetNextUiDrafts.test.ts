// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { forgetNextUiDrafts } from './forgetNextUiDrafts'

afterEach(() => localStorage.clear())

it('forgets the drafts the new design kept, and nothing else', () => {
  localStorage.setItem('workshop-app:draft:ada/new', '{"at":1,"draft":["half a thought"]}')
  localStorage.setItem('workshop-app:draft:ada/chat/w/3', '{"at":2,"draft":["another"]}')
  localStorage.setItem('authToken', 'token')
  localStorage.setItem('workshop-app:theme', 'dark')
  forgetNextUiDrafts()
  expect(Object.keys(localStorage).toSorted()).toEqual(['authToken', 'workshop-app:theme'])
})
