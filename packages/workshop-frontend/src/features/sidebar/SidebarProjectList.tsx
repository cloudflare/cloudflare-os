import type { SidebarModel, SidebarProject } from './sidebarModel'
import type { OpenLocation } from './useOpenLocation'
import { useExpandedProjects } from './sidebarPrefs'
import SidebarProjectRow from './SidebarProjectRow'
import SidebarGroupLabel from './SidebarGroupLabel'
import SidebarQuietLine from './SidebarQuietLine'

/** The Projects view: pinned projects, when there are any, then the rest by last activity. */
const SidebarProjectList = ({ model, loading, open, now }: {
  model: SidebarModel
  loading: boolean
  open: OpenLocation
  now: number
}) => {
  const { isExpanded, onToggle } = useExpandedProjects(open.workspaceId)
  const rows = (projects: SidebarProject[]) => projects.map((project) => (
    <SidebarProjectRow
      key={project.workspace.id}
      project={project}
      expanded={isExpanded(project.workspace.id)}
      onToggle={() => onToggle(project.workspace.id)}
      open={open}
      now={now}
    />
  ))

  return (
    <>
      {model.pinned.length > 0 && (
        <section aria-label="Pinned" className="flex flex-col">
          <SidebarGroupLabel>Pinned</SidebarGroupLabel>
          {rows(model.pinned)}
        </section>
      )}
      <section aria-label="Projects" className="flex flex-col">
        <SidebarGroupLabel>Projects</SidebarGroupLabel>
        {model.projects.length > 0
          ? rows(model.projects)
          : <SidebarQuietLine>{loading ? 'Loading…' : model.pinned.length > 0 ? 'No other projects' : 'No projects yet'}</SidebarQuietLine>}
      </section>
    </>
  )
}

export default SidebarProjectList
