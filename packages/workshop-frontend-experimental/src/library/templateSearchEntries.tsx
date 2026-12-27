import type { OutputFormatOffer } from '@gadgets/workshop-shared/api'
import type { SearchEntry } from '@/blocks/SearchDialog'
import { FormatIcon } from '@/components/FormatIcon'
import { templateCreator, templateType, type Template } from './templates'

/**
 * Search's way to start something new as one of the formats the deployment offers: an entry each,
 * in its order, "New document", found by its name, in the singular or the plural, and by what
 * starting one is called. One that can be asked for by name is handed to `onStart` by its id,
 * which is to start a chat that asks for it, as the library's New menu does. One whose blueprint
 * has something to set up first cannot be asked for in a message, so its template's page is gone
 * to instead (`onOpenTemplate`), where it is set up, and its entry says so. Found by typing only:
 * none is offered before that.
 */
export const formatEntries = (
  formats: readonly OutputFormatOffer[],
  onStart: (formatId: string) => void,
  onOpenTemplate: (templateId: string) => void,
): SearchEntry[] =>
  formats.map(({ blueprintId, output: { id, noun, plural, icon }, requiresSetup }) => ({
    key: `format:${id}:${blueprintId}`,
    group: 'New',
    title: `New ${noun.toLowerCase()}`,
    keywords: [plural, 'create', 'make', 'start'],
    detail: requiresSetup ? 'Set up first' : undefined,
    icon: <FormatIcon name={icon} />,
    onSelect: () => (requiresSetup ? onOpenTemplate(blueprintId) : onStart(id)),
  }))

/**
 * Search's way to the templates: an entry for each the Templates page lists, in the order given,
 * by its name, with who it is by at its end, as names repeat, and found by what it makes
 * ("document") too. One with no name is left out, as there is nothing to find it by. Choosing one
 * hands its id to `onOpen`, which is to go to its own page, where it is used. Found by typing
 * only: none is offered before that.
 */
export const templateEntries = (templates: readonly Template[], onOpen: (templateId: string) => void): SearchEntry[] =>
  templates.filter(({ metadata }) => metadata.title.trim() !== '').map((template) => {
    const { noun, icon } = templateType(template)
    return {
      key: `template:${template.id}`,
      group: 'Blueprints',
      title: template.metadata.title.trim(),
      keywords: [noun],
      detail: templateCreator(template).name || undefined,
      icon: <FormatIcon name={icon} />,
      onSelect: () => onOpen(template.id),
    }
  })
