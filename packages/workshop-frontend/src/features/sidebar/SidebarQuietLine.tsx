/** One line of muted text where a list is loading or empty. No illustrations, as in the harnesses. */
const SidebarQuietLine = ({ children }: { children: string }) => (
  <p className="flex h-7 items-center px-2 text-[12px] text-kumo-inactive">{children}</p>
)

export default SidebarQuietLine
