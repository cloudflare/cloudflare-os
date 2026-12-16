import type { SavedType } from '@/files/saveStream'

/** What a template saved to the device ends in, which is what another Workshop takes one in as. */
export const TEMPLATE_FILE_EXTENSION = '.gadget'

/** What a template's file is, for the browser's save window. */
export const TEMPLATE_FILE_TYPE: SavedType = { description: 'Blueprint', contentType: 'application/octet-stream', extension: TEMPLATE_FILE_EXTENSION }

/**
 * What a template is saved as on the device: its title, made safe as a file's name, and the
 * version it is at, as the old app named it (`makeBlueprintFilename`), so that two versions of
 * one saved side by side can be told apart.
 */
export const templateFileName = (title: string, version: number) =>
  `${title.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'blueprint'}-v${version}${TEMPLATE_FILE_EXTENSION}`
