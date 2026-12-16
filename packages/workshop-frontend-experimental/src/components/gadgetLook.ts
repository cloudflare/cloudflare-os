import type { GadgetIcon, GadgetLook, IconColor } from '@/prefs/preferenceFields'
import type { FormatIconName } from './FormatIcon'

/** The name of each picture a gadget's icon can be drawn as (`GADGET_ICONS`, the order they are offered in). */
export const GADGET_ICON_NAMES = {
  app: 'App',
  document: 'Document',
  spreadsheet: 'Spreadsheet',
  slides: 'Slides',
  notebook: 'Notebook',
  checklist: 'Checklist',
  kanban: 'Board',
  gantt: 'Timeline',
  calendar: 'Calendar',
  timer: 'Timer',
  gauge: 'Dashboard',
  chart: 'Chart',
  pulse: 'Activity',
  target: 'Target',
  database: 'Database',
  flow: 'Workflow',
  form: 'Form',
  code: 'Code',
  bug: 'Bug',
  search: 'Search',
  calculator: 'Calculator',
  wallet: 'Wallet',
  receipt: 'Receipt',
  bag: 'Shopping bag',
  package: 'Package',
  people: 'People',
  chat: 'Chat',
  mail: 'Mail',
  bell: 'Bell',
  lock: 'Lock',
  book: 'Book',
  cap: 'Graduation cap',
  flask: 'Flask',
  pencil: 'Pencil',
  palette: 'Palette',
  image: 'Picture',
  video: 'Video',
  music: 'Music',
  mic: 'Microphone',
  sparkle: 'Sparkle',
  gamepad: 'Game',
  trophy: 'Trophy',
  star: 'Star',
  heart: 'Heart',
  food: 'Food',
  dumbbell: 'Fitness',
  plant: 'Plant',
  plane: 'Travel',
  map: 'Map pin',
  globe: 'Globe',
} as const satisfies Record<GadgetIcon, string>

/**
 * The class that draws a gadget's glyph, a line, in each colour (`theme.css`). The first has none:
 * it is the colour of the text the icon is in, as any glyph is.
 */
export const GADGET_LINES = {
  contrast: undefined,
  red: 'text-(--color-gadget-red)',
  orange: 'text-(--color-gadget-orange)',
  green: 'text-(--color-gadget-green)',
  teal: 'text-(--color-gadget-teal)',
  blue: 'text-(--color-gadget-blue)',
  purple: 'text-(--color-gadget-purple)',
  pink: 'text-(--color-gadget-pink)',
} as const satisfies Record<IconColor, string | undefined>

// The picture nearest each format's glyph, for a gadget made as one.
const FORMAT_ICONS = {
  fileText: 'document',
  gridNine: 'spreadsheet',
  presentation: 'slides',
  appWindow: 'app',
  flowArrow: 'flow',
  kanban: 'kanban',
  chartBar: 'chart',
  table: 'spreadsheet',
  notebook: 'notebook',
  listChecks: 'checklist',
} as const satisfies Record<FormatIconName, GadgetIcon>

// A name this build has, or none: a newer server may say a picture or a colour it does not.
const known = <Name extends string>(names: Record<Name, unknown>, name: Name | undefined) =>
  name !== undefined && Object.hasOwn(names, name) ? name : undefined

/**
 * How a gadget's icon is drawn, whole: as `look` has it, and for what that leaves out or this
 * build does not have, as the format it was made as (a Document, …), or else as an app, in the
 * page's opposite.
 */
export const gadgetLookOf = (look: GadgetLook | undefined, format?: FormatIconName): Required<GadgetLook> => ({
  icon: known(GADGET_ICON_NAMES, look?.icon) ?? (format && Object.hasOwn(FORMAT_ICONS, format) ? FORMAT_ICONS[format] : 'app'),
  color: known(GADGET_LINES, look?.color) ?? 'contrast',
})
