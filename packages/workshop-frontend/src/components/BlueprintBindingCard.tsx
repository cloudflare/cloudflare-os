import { Checkbox } from '@cloudflare/kumo'
import type { RpcStub } from 'capnweb'
import { GatekeeperIcon } from './GatekeeperIcon'
import { WorkshopInput, WorkshopInputArea } from './WorkshopControls'
import type { BlueprintBindingAnnotation, GadgetClient, GatekeeperCreationSpec } from '@gadgets/workshop-shared/api'

export type BindingCardData = {
  bindingName: string
  resourceTitle: string
  vendorId?: string
  creationSpec: GatekeeperCreationSpec
  annotation: BlueprintBindingAnnotation
}

/**
 * Whether a blueprint carries a binding to this connection. The backend's export leaves out the
 * admin connection, which its owner adds for their own deployment, so it has no blueprint settings
 * to edit.
 */
export function inBlueprints(spec: GatekeeperCreationSpec): boolean {
  return spec.type !== 'admin'
}

// Names what the box would suggest, since a model binding's title (a spawner's display name, say)
// doesn't say which model that is.
const suggestValueLabel = (spec: GatekeeperCreationSpec, resourceTitle: string): string => {
  switch (spec.type) {
    case 'gatekeeper': {
      const title = resourceTitle.trim()
      return title ? `Suggest "${title}" by default` : 'Suggest this resource by default'
    }
    case 'aiModel':
      return `Suggest "${spec.modelName}" by default`
    case 'agentSpawner':
      if (spec.config.modelId === null) return 'Suggest running no agent by default'
      return spec.modelName
        ? `Suggest "${spec.modelName}" for this agent by default`
        : 'Suggest this agent setup by default'
    case 'ambient':
    case 'admin':
      // Ambient resources and the admin connection are excluded from blueprints, so this never renders.
      return 'Suggest this by default'
  }
}

export function BlueprintBindingCard({
  data,
  onChange,
  autoFocusDescription,
  flat = false,
}: {
  data: BindingCardData
  onChange: (annotation: BlueprintBindingAnnotation) => void
  autoFocusDescription?: boolean
  /** When true, render without the outer card chrome (border, background, divider). */
  flat?: boolean
}) {
  const { bindingName, resourceTitle, vendorId, creationSpec, annotation } = data
  const titleId = `blueprint-binding-title-${bindingName}`
  const descriptionId = `blueprint-binding-desc-${bindingName}`
  const displayTitle = annotation.title || resourceTitle || bindingName

  const containerClass = flat
    ? 'space-y-3'
    : 'rounded-xl border border-kumo-line bg-kumo-base'
  const headerClass = flat
    ? 'flex items-start gap-3'
    : 'flex items-start gap-3 px-3 pt-3'
  const descriptionWrapperClass = flat ? '' : 'px-3 pt-2'
  const footerClass = flat
    ? 'flex items-center [&_label]:!text-[12px] [&_label]:!leading-4 [&_label]:!tracking-[-0.2px] [&_label]:!font-normal [&_label]:!text-kumo-subtle'
    : 'mt-2 flex items-center border-t border-kumo-line/70 px-3 py-2 [&_label]:!text-[12px] [&_label]:!leading-4 [&_label]:!tracking-[-0.2px] [&_label]:!font-normal [&_label]:!text-kumo-subtle'

  return (
    <div className={containerClass}>
      <div className={headerClass}>
        <GatekeeperIcon vendorId={vendorId} fallbackText={resourceTitle || bindingName} />
        <div className="min-w-0 flex-1">
          <label htmlFor={titleId} className="sr-only">Connection name</label>
          <WorkshopInput
            id={titleId}
            aria-label={`Name for ${bindingName}`}
            value={annotation.title}
            onChange={(e) => onChange({ ...annotation, title: e.target.value })}
            placeholder="Connection name"
            className="!h-8 w-full bg-kumo-base text-[13px] leading-5 font-medium tracking-[-0.25px]"
          />
          <p className="mt-1 text-[11px] leading-4 tracking-[-0.1px] text-kumo-inactive">
            Referenced in code as: <span className="font-mono text-kumo-subtle">{bindingName}</span>
          </p>
        </div>
      </div>

      <div className={descriptionWrapperClass}>
        <WorkshopInputArea
          id={descriptionId}
          aria-label={`Help text for ${displayTitle}`}
          value={annotation.description}
          onChange={(e) => onChange({ ...annotation, description: e.target.value })}
          placeholder="What should people connect here?"
          rows={2}
          autoFocus={autoFocusDescription}
          className="w-full resize-none"
        />
      </div>

      <div className={footerClass}>
        <Checkbox
          label={suggestValueLabel(creationSpec, resourceTitle)}
          checked={annotation.suggestValue ?? false}
          onCheckedChange={(checked) =>
            onChange({ ...annotation, suggestValue: checked === true })
          }
        />
      </div>
    </div>
  )
}

export function defaultAnnotation(): BlueprintBindingAnnotation {
  return { title: '', description: '', suggestValue: false }
}

export async function loadBindingCardData(
  gadget: RpcStub<GadgetClient>,
  meta: { name: string; resourceTitle: string; vendorId?: string },
): Promise<BindingCardData | null> {
  const gk = await gadget.getBinding(meta.name)
  try {
    if (!gk) return null
    const creationSpecP = gk.getCreationSpec()
    const annotationP = gadget.getBlueprintAnnotation(meta.name)
    const [creationSpec, existing] = await Promise.all([creationSpecP, annotationP])
    return {
      bindingName: meta.name,
      resourceTitle: meta.resourceTitle,
      vendorId: meta.vendorId,
      creationSpec,
      annotation: existing ?? { ...defaultAnnotation(), title: meta.resourceTitle || meta.name },
    }
  } finally {
    gk?.[Symbol.dispose]()
  }
}
