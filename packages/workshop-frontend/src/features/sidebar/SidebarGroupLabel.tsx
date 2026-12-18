/** The quiet label over a group of rows ("Pinned", "Projects"). */
const SidebarGroupLabel = ({ children }: { children: string }) => (
  <h3 className="flex h-7 shrink-0 items-end px-2 pb-1 text-[12px] font-medium text-kumo-inactive">{children}</h3>
)

export default SidebarGroupLabel
