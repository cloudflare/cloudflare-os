import { Checkbox } from '@cloudflare/kumo'
import type { RpcStub } from 'capnweb'
import { GatekeeperIcon } from './GatekeeperIcon'
import { WorkshopInput, WorkshopInputArea } from './WorkshopControls'
import { isCatalogModel, type BlueprintBindingAnnotation, type GadgetClient, type GatekeeperCreationSpec } from '@gadgets/workshop-shared/api'

export type BindingCardData = {
  bindingName: string
  resourceTitle: string
  vendorId?: string
  creationSpec: GatekeeperCreationSpec
  annotation: BlueprintBindingAnnotation
}

// A card's footer: a suggestion the publisher may opt into, the one the blueprint makes anyway, or
// nothing (a spawner from before its model's name was recorded).
type Footer = { offer: string } | { notice: string } | null

// A blueprint suggests a public model (see isCatalogModel) without asking, so the card names it.
// Any other model ID may be private, so the publisher opts in, told the very ID that would show.
const modelFooter = (provider: string, modelName: string): Footer =>
  isCatalogModel(modelName, provider)
    ? { notice: modelName }
    : { offer: `Suggest "${modelName}" by default` }

const footerFor = (spec: GatekeeperCreationSpec, resourceTitle: string): Footer => {
  switch (spec.type) {
    case 'gatekeeper': {
      const title = resourceTitle.trim()
      return { offer: title ? `Suggest "${title}" by default` : 'Suggest this resource by default' }
    }
    case 'aiModel':
      return modelFooter(spec.provider, spec.modelName)
    case 'agentSpawner':
      if (spec.config.modelId === null) return { notice: 'No agent' }
      return spec.modelProvider && spec.modelName
        ? modelFooter(spec.modelProvider, spec.modelName)
        : null
    case 'ambient':
      // Ambient resources are auto-provided and excluded from blueprints, so this never renders.
      return null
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
  const footer = footerFor(creationSpec, resourceTitle)
  const descriptionWrapperClass = flat ? '' : footer ? 'px-3 pt-2' : 'px-3 pt-2 pb-3'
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

      {footer && (
        <div className={footerClass}>
          {'offer' in footer ? (
            <Checkbox
              label={footer.offer}
              checked={annotation.suggestValue ?? false}
              onCheckedChange={(checked) =>
                onChange({ ...annotation, suggestValue: checked === true })
              }
            />
          ) : (
            <p className="m-0 text-[12px] leading-4 font-normal tracking-[-0.2px] text-kumo-subtle">
              Suggested to people using this blueprint: {footer.notice}
            </p>
          )}
        </div>
      )}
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
