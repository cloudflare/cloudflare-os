type Props = {
  workspaceTitle: string
  // Absent for the owner's own view.
  ownerName?: string
}

/** The workspace and its owner, as the share dialog's snapshot preview names what it previews. */
export const GadgetUseTitle = ({ workspaceTitle, ownerName }: Props) => (
  <div className="flex items-center gap-2 min-w-0">
    {/* Baseline-aligned, not centred: the two sizes of text would otherwise sit 1px apart. */}
    <span className="flex min-w-0 items-baseline gap-2">
      <span className="text-[14px] leading-5 font-medium tracking-[-0.25px] text-kumo-default truncate">
        {workspaceTitle}
      </span>

      {ownerName && (
        <span className="text-xs text-kumo-inactive flex-shrink-0">
          by {ownerName}
        </span>
      )}
    </span>
  </div>
)
