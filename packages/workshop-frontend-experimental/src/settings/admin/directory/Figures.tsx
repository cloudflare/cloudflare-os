import type { Figure } from './directoryText'

/** Counts of an account or a workspace, each a figure over what it counts, a few to a line. */
export const Figures = ({ label, figures }: { label: string; figures: Figure[] }) => (
  <div className="@container">
    <dl aria-label={label} className="grid grid-cols-2 gap-3 @md:grid-cols-4">
      {figures.map(({ value, label: counts }) => (
        // The figure is read after what it counts, and drawn over it.
        <div key={counts} className="flex flex-col-reverse justify-end rounded-3xl bg-kumo-tint px-5 py-4">
          <dt className="text-sm text-kumo-subtle">{counts}</dt>
          <dd className="text-2xl font-medium text-kumo-default tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  </div>
)
