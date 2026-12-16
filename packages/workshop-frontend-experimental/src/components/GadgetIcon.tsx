import { useState } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { hugeIcon } from '@gadgets/ui'
import './CustomIconMotion.css'
import type { GadgetIcon as GadgetPicture, GadgetLook } from '@/prefs/preferenceFields'
import {
  AiMagicIcon, Airplane01Icon, AppWindowIcon, BookOpen01Icon, BubbleChatIcon, Bug01Icon, Calculator01Icon,
  Calendar03Icon, ChartGanttIcon, ChartUpIcon, CheckListIcon, CodeXmlIcon, DatabaseIcon, Edit03Icon,
  FavouriteIcon, FileTextIcon, FlaskConicalIcon, FlowConnectionIcon, FormIcon, Gamepad01Icon,
  GraduationCapIcon, GridTableIcon, Image01Icon, InternetIcon, KanbanIcon, Location01Icon, Mail01Icon,
  Mic02Icon, MusicNote03Icon, Notebook02Icon, Notification01Icon, PackageIcon, PaintBoardIcon, Plant02Icon,
  Presentation01Icon, ReceiptDollarIcon, Search01Icon, ShoppingBag01Icon, SquareActivityIcon, SquareLock01Icon,
  StarIcon, StopWatchIcon, Target03Icon, TrophyIcon, UserMultiple02Icon, UtensilsIcon, Video01Icon,
  Wallet03Icon, type Icon, type IconProps,
} from './icons'
import { GADGET_LINES } from './gadgetLook'

// The two pictures drawn here, as the set's own are lost at the size of the rail's tile, in the
// set's manner (its grid of 24, its line of 1.5 with round ends): a dumbbell seen from the side,
// and a dial with its needle past noon.
const drawn = (paths: string[]) => hugeIcon(paths.map((d, key) => (
  ['path', { d, key, stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round', strokeWidth: '1.5' }] as const
)))
const DumbbellIcon = drawn([
  'M6.8 4.5C7.79 4.5 8.6 5.31 8.6 6.3V17.7C8.6 18.69 7.79 19.5 6.8 19.5C5.81 19.5 5 18.69 5 17.7V6.3C5 5.31 5.81 4.5 6.8 4.5Z',
  'M17.2 4.5C18.19 4.5 19 5.31 19 6.3V17.7C19 18.69 18.19 19.5 17.2 19.5C16.21 19.5 15.4 18.69 15.4 17.7V6.3C15.4 5.31 16.21 4.5 17.2 4.5Z',
  'M5 8.5H4.25C3.01 8.5 2 9.51 2 10.75V13.25C2 14.49 3.01 15.5 4.25 15.5H5',
  'M19 8.5H19.75C20.99 8.5 22 9.51 22 10.75V13.25C22 14.49 20.99 15.5 19.75 15.5H19',
  'M8.6 12H15.4',
])
const DialIcon = drawn([
  'M3.34 19.5A10 10 0 1 1 20.66 19.5',
  'M9.75 14.5A2.25 2.25 0 1 0 14.25 14.5A2.25 2.25 0 1 0 9.75 14.5Z',
  'M13.6 12.9L17 9.5',
])

// The glyph each picture is drawn as. A picture that is also a format (a document, a board, …)
// is that format's own glyph (`FormatIcon`), but for a diagram, which is a workflow here.
const GLYPHS = {
  app: AppWindowIcon,
  document: FileTextIcon,
  spreadsheet: GridTableIcon,
  slides: Presentation01Icon,
  notebook: Notebook02Icon,
  checklist: CheckListIcon,
  kanban: KanbanIcon,
  gantt: ChartGanttIcon,
  calendar: Calendar03Icon,
  timer: StopWatchIcon,
  gauge: DialIcon,
  chart: ChartUpIcon,
  pulse: SquareActivityIcon,
  target: Target03Icon,
  database: DatabaseIcon,
  flow: FlowConnectionIcon,
  form: FormIcon,
  code: CodeXmlIcon,
  bug: Bug01Icon,
  search: Search01Icon,
  calculator: Calculator01Icon,
  wallet: Wallet03Icon,
  receipt: ReceiptDollarIcon,
  bag: ShoppingBag01Icon,
  package: PackageIcon,
  people: UserMultiple02Icon,
  chat: BubbleChatIcon,
  mail: Mail01Icon,
  bell: Notification01Icon,
  lock: SquareLock01Icon,
  book: BookOpen01Icon,
  cap: GraduationCapIcon,
  flask: FlaskConicalIcon,
  pencil: Edit03Icon,
  palette: PaintBoardIcon,
  image: Image01Icon,
  video: Video01Icon,
  music: MusicNote03Icon,
  mic: Mic02Icon,
  sparkle: AiMagicIcon,
  gamepad: Gamepad01Icon,
  trophy: TrophyIcon,
  star: StarIcon,
  heart: FavouriteIcon,
  food: UtensilsIcon,
  dumbbell: DumbbellIcon,
  plant: Plant02Icon,
  plane: Airplane01Icon,
  map: Location01Icon,
  globe: InternetIcon,
} satisfies Record<GadgetPicture, Icon>

/**
 * A gadget's mark: a picture of what it is — a server-generated custom stroke glyph when
 * `icon === 'custom'` and `custom` has paths, or an app's window until another `icon` is chosen —
 * drawn in line as the glyphs around it are, and sized as they are (`size-5`). That is what tells
 * it from a workspace, whose icon is a solid shape with letters on it (`WorkspaceIcon`). It is the
 * colour of the text it is in until it is given a `color`, one of a workspace's.
 */
// Rounded squircle matching Hugeicons' 24x24 optical frame, traced smoothly while a custom icon draws.
const LOADING_OUTLINE =
  'M12 3.25C17.25 3.25 20.75 6.75 20.75 12C20.75 17.25 17.25 20.75 12 20.75C6.75 20.75 3.25 17.25 3.25 12C3.25 6.75 6.75 3.25 12 3.25Z'
const LOADING_SPARK =
  'M12 9.25L12.75 11.25L14.75 12L12.75 12.75L12 14.75L11.25 12.75L9.25 12L11.25 11.25Z'

export const GadgetIcon = ({ icon = 'app', color = 'contrast', custom, generating, size = '1em', weight = 'regular', className, ...props }: GadgetLook & IconProps) => {
  const isCustom = icon === 'custom' && custom !== undefined && custom.paths.length > 0
  const isGenerating = Boolean(generating) && !isCustom
  const [transition, setTransition] = useState({ wasGenerating: isGenerating, reveal: false })
  if (transition.wasGenerating !== isGenerating) {
    setTransition({ wasGenerating: isGenerating, reveal: transition.wasGenerating && !isGenerating && isCustom })
  }
  const reveal = transition.reveal && isCustom

  const colorClass = Object.hasOwn(GADGET_LINES, color) ? GADGET_LINES[color] : undefined
  const strokeWidth = weight === 'bold' ? 2.25 : 1.5

  if (isGenerating) {
    return (
      <svg
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="none"
        aria-hidden="true"
        data-icon-generating=""
        className={cn(className, colorClass)}
        {...props}
      >
        <path
          d={LOADING_OUTLINE}
          stroke="currentColor"
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
          opacity={0.18}
        />
        <path
          d={LOADING_OUTLINE}
          pathLength={100}
          stroke="currentColor"
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
          className="gadget-icon-trace"
        />
        <path d={LOADING_SPARK} fill="currentColor" className="gadget-icon-spark" />
      </svg>
    )
  }

  if (isCustom) {
    return (
      <svg
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={cn(className, colorClass, reveal && 'icon-custom-reveal')}
        {...props}
      >
        {custom.paths.map((d, index) => <path key={index} d={d} />)}
      </svg>
    )
  }
  // A picture or a colour this build does not have, as a newer server may guess one, is drawn as the first.
  const Glyph = (icon !== 'custom' && Object.hasOwn(GLYPHS, icon) ? GLYPHS[icon] : undefined) ?? AppWindowIcon
  return <Glyph aria-hidden="true" size={size} weight={weight} className={cn(className, colorClass)} {...props} />
}
