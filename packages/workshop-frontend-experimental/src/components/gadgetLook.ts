import type { GadgetCustomIcon, GadgetIcon, GadgetLook, GadgetLookIcon, IconColor } from '@/prefs/preferenceFields'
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
  pulse: 'Monitor',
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

/** Fully resolved gadget look: concrete icon selection, colour, and any available custom artwork. */
export type ResolvedGadgetLook = {
  icon: GadgetLookIcon
  color: IconColor
  custom?: GadgetCustomIcon
}

/** Display label for any gadget icon selection, including server-generated custom artwork. */
export const gadgetIconName = (icon: GadgetLookIcon): string =>
  (icon === 'custom' ? 'Custom' : (GADGET_ICON_NAMES[icon] ?? GADGET_ICON_NAMES.app))

/** Structural equality for `GadgetLook`, including custom SVG paths. */
export const sameGadgetLook = (a: GadgetLook | undefined, b: GadgetLook | undefined): boolean => {
  if (a === b) return true
  if (!a || !b || a.icon !== b.icon || a.color !== b.color) return false
  const ap = a.custom?.paths
  const bp = b.custom?.paths
  if (ap === bp) return true
  if (!ap || !bp || ap.length !== bp.length) return false
  return ap.every((d, index) => d === bp[index])
}

/**
 * How a gadget's icon is drawn, whole: as `look` has it, and for what that leaves out, as the
 * format it was made as (a Document, …), or else as an app, in the page's opposite. Available
 * `custom` artwork is preserved regardless of the active preset so the picker can switch back.
 */
export const gadgetLookOf = (look: GadgetLook | undefined, format?: FormatIconName): ResolvedGadgetLook => {
  const custom = look?.custom && look.custom.paths.length > 0 ? look.custom : undefined
  const fallback: GadgetIcon = format && Object.hasOwn(FORMAT_ICONS, format) ? FORMAT_ICONS[format] : 'app'
  const icon: GadgetLookIcon = look?.icon === 'custom'
    ? (custom ? 'custom' : fallback)
    : (look?.icon ?? fallback)
  return {
    icon,
    color: look?.color ?? 'contrast',
    ...(custom ? { custom } : {}),
  }
}
