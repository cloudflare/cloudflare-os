import { buildDescription } from "@gadgets/gatekeeper-kit/action-description";
import type { ActionPresentation } from "@gadgets/gatekeeper-kit/actions";
import type { ActionKind } from "@gadgets/workshop-shared/gatekeeper";
import { obj, pick, type Data } from "./wire";
import { needsImportAnalysis, type Grant, type Kind, type Ref } from "./resources";
import type { Change } from "./writes";

// Each method that can be eligible has a separate stable rule. Descendant
// capabilities inherit only the groups that are reachable from the binding.
const eligible: Partial<Record<Kind, string>> = {
  Collection: "createDraft createTranslation duplicate",
  Entry: "update releaseLock",
  // Rule 1 allows restore. EmDash clears the live revision and schedule and restores a draft.
  TrashedEntry: "restore",
  Discussion: "start updateAnchors",
  Thread: "editComment setStatus",
  Schema: "reorderCollections registerOrphan createBlockType",
  CollectionModel: "update addField updateField reorderFields",
  BlockType: "update",
  MediaLibrary: "upload move createFolder",
  MediaFolder: "upload rename",
  Asset: "update",
  Bylines: "create",
  Byline: "update",
  Taxonomies: "create",
  Taxonomy: "update createTerm updateTerm reorderTerms",
  Layout: "createSection createWidgetArea",
  Menu: "rename",
  Section: "update",
  Administration: "invalidateCache",
  Users: "update",
  Redirects: "create",
  Maintenance: "repairMediaUsage retryMediaWork",
  Transfers: "startExport createImport",
  Export: "advance resumeAfterReview",
  Import: "uploadFile analyze",
};
// These operations only have a manual definition. Eligible operations also have
// a manual sibling for payloads that the policy below excludes from automation.
const reviewOnly: Partial<Record<Kind, string>> = {
  // Rule 5 covers publication, including a visitor comment that can go live immediately.
  // Rule 1 covers unpublished removals, discarded drafts and trash.
  // Rule 5. Term assignments and restored references can affect live or scheduled translations.
  // Rule 7. Even a claim without takeover can revoke a same-account lease.
  Entry:
    "acquireLock restoreRevision setTerms postComment publish unpublish schedule unschedule discardDraft trash",
  // Rule 1 covers permanent deletion, replacement and cleanup.
  TrashedEntry: "deletePermanently",
  // Rule 2 covers email to earlier participants, even on replies without mentions.
  Thread: "reply deleteComment delete",
  // Rule 1. Creation can finish deleting an older collection at the same slug.
  Schema: "createCollection deleteCollection",
  CollectionModel: "deleteField",
  MediaFolder: "delete",
  Asset: "replaceImage delete",
  Bylines: "delete",
  Taxonomy: "delete deleteTerm",
  Section: "delete",
  // Rules 1 and 5 cover removal and deployment of live navigation, widgets and routes.
  Layout: "createMenu",
  Menu: "addItem updateItem deleteItem reorder replaceItems delete",
  WidgetArea: "addWidget updateWidget deleteWidget reorder delete",
  Redirects: "update delete pruneMissingPages clearMissingPages",
  // Rules 1 and 5 cover moderation, schema activation, site configuration and import execution.
  BlockType: "activate",
  Moderation: "setStatus bulk delete",
  Administration: "updateSettings",
  // Rule 1. A rebuild drops the live search index. Media maintenance can
  // also drop a pending collection's table.
  Maintenance:
    "configureSearch rebuildSearch advanceMediaActivation advanceMediaIndex retryCollectionDeletion",
  Import: "execute advance cancel abandon resumeAfterReview",
  // Rule 7 covers membership and sign-in policy.
  Users: "setEnabled addDomain updateDomain deleteDomain",
  // Rule 4 covers third-party service calls with arbitrary effects.
  PluginTools: "call",
};

export function definitionName(kind: Kind, method: string, auto: boolean) {
  return kind + "." + method + (auto ? "" : ".review");
}

export function* actionPolicies() {
  for (const resource of Object.keys({ ...eligible, ...reviewOnly }) as Kind[]) {
    const automatic = eligible[resource]?.split(" ") ?? [];
    for (const method of [...automatic, ...(reviewOnly[resource]?.split(" ") ?? [])]) {
      const kind = kindFor(resource, method);
      // The agent must yield when it needs a provider result to take its next step.
      const delivery =
        ["PluginTools", "Transfers", "Export", "Import"].includes(resource) ||
        method === "replaceItems" ||
        method === "replaceImage" ||
        method === "advanceMediaIndex"
          ? ("await-decision" as const)
          : ("continue-with-simulation" as const);
      yield {
        delivery,
        name: definitionName(resource, method, false),
        kind,
        autoApprovable: false,
      };
      if (automatic.includes(method))
        yield {
          delivery,
          name: definitionName(resource, method, true),
          kind,
          autoApprovable: true,
        };
    }
  }
}

const children: Partial<Record<Kind, Kind[]>> = {
  Site: ["Collection", "MediaLibrary", "Bylines", "Taxonomies", "Layout"],
  Collection: ["Entry", "TrashedEntry"],
  Entry: ["Discussion"],
  Discussion: ["Thread"],
  Schema: ["CollectionModel", "BlockType"],
  MediaLibrary: ["MediaFolder", "Asset"],
  Bylines: ["Byline"],
  Taxonomies: ["Taxonomy"],
  Layout: ["Menu", "Section", "WidgetArea"],
  Administration: ["Users", "Redirects", "Maintenance"],
  Transfers: ["Import", "Export"],
};
function words(s: string) {
  return s.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
}
function kindFor(kind: Kind, method: string): ActionKind {
  const label =
    method === "advanceMediaIndex"
      ? "advance media indexing and pending collection deletions"
      : words(method);
  return {
    tag: "emdash-" + kind.toLowerCase() + "-" + method.toLowerCase(),
    label: label[0].toUpperCase() + label.slice(1) + " (" + words(kind) + ")",
  };
}
export function allowedKinds(grant: Grant, canAnalyze = true) {
  if (
    grant.ref.collectionId ||
    grant.ref.kind === "Entry" ||
    grant.ref.kind === "Taxonomy" ||
    children.Layout?.includes(grant.ref.kind)
  )
    return [];
  const seen = new Set<Kind>([grant.ref.kind]);
  const actions: ActionKind[] = [];
  for (const k of seen) {
    for (const child of children[k] ?? []) seen.add(child);
    for (const m of eligible[k]?.split(" ") ?? []) {
      if (canAnalyze || !needsImportAnalysis(k, m)) actions.push(kindFor(k, m));
    }
  }
  return actions;
}
export function verdict(ref: Ref, method: string, args: Data, requiresReview: boolean) {
  // Rule 1 covers destructive operations and removal of existing values.
  if (
    /^delete|^(trash|discardDraft|clearMissingPages|pruneMissingPages|retryCollectionDeletion|replaceItems|replaceImage|abandon|cancel)$/.test(
      method,
    )
  )
    return false;
  // Rule 1. Replacing choices can erase saved author mappings and settings.
  if (ref.kind === "Import" && method === "analyze" && args.choices !== undefined) return false;
  // Rule 1. A theme can lose a whole section when the slug it uses disappears.
  if (ref.kind === "Section" && method === "update") {
    const patch = obj(args.patch);
    if (Object.hasOwn(patch, "content") || (patch.slug !== undefined && patch.slug !== ref.id))
      return false;
  }
  // Rule 1. EmDash hides links to deleted collections on read but still
  // stores them, so even an apparent addition can remove a saved link.
  if (ref.kind === "Taxonomy" && method === "update" && obj(args.patch).collections !== undefined)
    return false;
  // Rules 1 and 5 cover changing or removing custom fields shared across public bylines.
  if (ref.kind === "Byline" && method === "update" && obj(args.patch).customFields !== undefined)
    return false;
  if (
    ref.kind === "Bylines" &&
    method === "create" &&
    obj(args.input).translationOf &&
    obj(args.input).customFields !== undefined
  )
    return false;
  if (ref.kind === "Entry" && method === "update") {
    const change = obj(args.changes);
    // Rule 1. EmDash compares only locale-visible credits but replaces all of them.
    if (change.bylines !== undefined) return false;
    // Rule 1. Replacing a visible list can also remove links to trashed entries.
    if (Object.keys(obj(change.references ?? {})).length) return false;
    if (change.replaceBlocks || Object.values(obj(change.fields ?? {})).some((v) => v === null))
      return false;
  }
  // Rule 2 covers notifications outside the bound review thread.
  if (typeof args.body === "string" && /<@[^>]+>/.test(args.body)) return false;
  // Rule 4 covers arbitrary plugin calls, even for a tool marked read-only.
  if (ref.kind === "PluginTools") return false;
  if (ref.kind === "Users") {
    // Rule 7 covers changes to login, membership and editing permissions.
    if (method !== "update") return false;
    const patch = obj(args.patch);
    if (Object.keys(patch).some((key) => key !== "name")) return false;
    // Rule 1. EmDash saves a blank name verbatim, erasing the old one.
    if (typeof patch.name !== "string" || !patch.name.trim()) return false;
  }
  // Runtime checks include Rule 1 for clearing a saved localized taxonomy label.
  if (requiresReview) return false;
  // Rule 5 covers publishing, deployment, live navigation, moderation and import execution.
  if (ref.kind === "WidgetArea" || (ref.kind === "Menu" && method !== "rename")) return false;
  // Rule 5 covers deploying a new route. Only a disabled new rule is inert.
  if (ref.kind === "Redirects" && (method !== "create" || obj(args.rule ?? {}).enabled !== false))
    return false;
  // Rules 5 and 7 allow only presentation changes without review.
  if (
    ref.kind === "CollectionModel" &&
    method === "update" &&
    Object.keys(obj(args.settings)).some(
      (key) =>
        ![
          "label",
          "labelSingular",
          "description",
          "icon",
          "group",
          "sortOrder",
          "admin",
          "titleField",
          "dateField",
        ].includes(key),
    )
  )
    return false;
  // Rule 5 covers a breaking block schema change.
  if (ref.kind === "BlockType" && obj(args.patch ?? {}).breaking) return false;
  return eligible[ref.kind]?.split(" ").includes(method) ?? false;
}

/** Deleting a parent comment also removes its entire reply tree. */
export function deletesComments(change: Change) {
  return (
    change.ref.kind === "Moderation" &&
    (change.method === "delete" || (change.method === "bulk" && change.args.action === "delete"))
  );
}

export function describeAction(grant: Grant, x: Change): ActionPresentation {
  const kind = kindFor(x.ref.kind, x.method);
  let summary = kind.label + " on " + new URL(grant.origin).host + ".";
  if (x.ref.kind === "Import" && x.method === "advance")
    summary =
      "Run one step of the import with the package and plan below. Approve only if you have reviewed the mappings and settings in this plan.";
  if (x.ref.kind === "Import" && x.method === "analyze" && x.args.choices !== undefined)
    summary =
      "Replace the import plan’s choices. EmDash resets omitted mappings and settings to their defaults. Workshop checks the plan before writing, but a simultaneous edit can still be overwritten. Read the revised plan before executing the import.";
  if (x.ref.kind === "Entry" && x.method === "update") {
    const changes = obj(x.args.changes);
    const warnings = [];
    if (changes.bylines)
      warnings.push(
        "Replace all saved credits. EmDash may remove credits that have no variant in this entry’s locale, even if every visible credit is kept.",
      );
    if (Object.keys(obj(changes.references ?? {})).length)
      warnings.push(
        "Replace the selected reference lists. EmDash may permanently remove links to trashed entries, even if every visible link is kept.",
      );
    if (warnings.length) summary = warnings.join(" ");
  }
  if (x.ref.kind === "Entry" && x.method === "restoreRevision")
    summary =
      (x.restoreState === "draft"
        ? "Restore an earlier revision as the working draft."
        : "Restore an earlier revision directly to the live entry. This may replace shared links.") +
      (x.restoreScheduledAt
        ? " The existing publication schedule stays in place. The restored content can go live at the scheduled time without another approval."
        : "") +
      " Workshop checks for changes just before the restore, but EmDash can still overwrite a simultaneous edit.";
  if (x.ref.kind === "Entry" && x.method === "acquireLock")
    summary = obj(x.args.options ?? {}).takeover
      ? "Take over the edit lock. This can replace another editor’s lease, including one held by a different account."
      : "Acquire the edit lock. This can replace another chat’s or browser’s lease on the same EmDash account.";
  if (x.ref.kind === "Entry" && x.method === "unschedule")
    summary =
      "Cancel the scheduled publication. Workshop checks the saved time just before cancellation, but a simultaneous change can still be cancelled.";
  if (x.ref.kind === "Entry" && x.method === "schedule")
    summary =
      "Schedule publication. EmDash checks the revision only when setting the schedule. Later edits can go live at the scheduled time.";
  if (x.method === "postComment")
    summary =
      "Submit a public visitor comment under the supplied name and email address. It may appear immediately.";
  if (x.ref.kind === "Thread" && x.method === "reply")
    summary =
      "Reply to this editorial thread. EmDash may email the reply to the thread creator and earlier participants.";
  if (x.ref.kind === "Section" && x.method === "update") {
    const patch = obj(x.args.patch);
    if (patch.slug !== undefined && patch.slug !== x.ref.id)
      summary =
        "Change the section slug. Live pages that still use the old slug may stop showing this section. EmDash does not keep an alias.";
    if (x.sectionRemovals?.length) {
      summary += " Remove saved section content (" + x.sectionRemovals.join(", ") + ").";
      if (patch.previewMediaId && x.sectionRemovals.includes("preview image"))
        summary +=
          " If the replacement media is unavailable the section will have no preview image.";
    }
  }
  if (x.method === "setTerms")
    summary =
      "Replace the term selection for all translations of this entry. The change can affect published or scheduled content.";
  if (x.method === "rebuildSearch")
    summary =
      "Rebuild search for this collection. EmDash drops the live search index before recreating it. The collection can disappear from public search during the rebuild and stay missing if it fails.";
  if (x.method === "advanceMediaIndex")
    summary =
      "Run one site-wide maintenance step. EmDash can advance pending collection deletions and permanently drop their content tables before indexing media.";
  if (x.method === "retryCollectionDeletion")
    summary =
      "Resume deleting this collection. Maintenance can permanently drop its content table.";
  if (x.method === "deletePermanently")
    summary =
      "Permanently delete this entry, its revision history, visitor comments, editorial threads, SEO data and byline credits. This releases its edit lock. If this is the last translation, including entries in Trash, EmDash also removes the group's term assignments and reference links to and from other entries. A simultaneous restore and deletion can still race the final check.";
  if (x.ref.kind === "WidgetArea" && x.method === "delete")
    summary =
      "Delete this widget area and every widget in it. A simultaneous widget change after the final check can also be deleted.";
  if (x.method === "createMenu")
    summary =
      "Create a menu for this locale. It may immediately replace fallback navigation, even if empty.";
  if (x.ref.kind === "Menu" && x.method === "deleteItem")
    summary = "Remove this menu item and every link nested under it.";
  if (x.method === "updateField" && !x.auto)
    summary =
      (x.bindsReference
        ? "Binding this reference combines links across translations and can remove live links. EmDash skips unresolved targets and keeps only the first match for a single selection. Binding disables indexing and removes the field from public search."
        : "Remove this field from public search.") +
      " Removing the last searchable field takes the entire collection out of search results.";
  if (x.method === "deleteField")
    summary =
      "Delete this field and all its stored values. This can clear the title or date setting and disable public search for the collection.";
  if (x.method === "reorderCollections")
    summary =
      Array.isArray(x.args.slugs) && !x.args.slugs.length
        ? "Reset the entire collection sidebar to alphabetical order. This clears every saved position."
        : "Replace the collection sidebar order. Omitted collections lose their saved positions and follow in alphabetical order.";
  if (x.method === "createCollection")
    summary =
      "Create this collection. EmDash may first finish a pending deletion at the same slug and permanently drop the previous content table and shared records, even if creation fails.";
  if (x.method === "deleteCollection")
    summary =
      "Permanently delete this collection, all its relations and the reference fields bound to them, including fields in other collections. This requires an empty collection and empty Trash.";
  if (
    x.ref.kind === "Taxonomy" &&
    x.method === "update" &&
    obj(x.args.patch).collections !== undefined
  )
    summary =
      "Replace the collections linked to this taxonomy in every locale. This can change public term counts and remove links to deleted collections that EmDash hides from the list.";
  if (
    x.ref.kind === "Taxonomy" &&
    x.method === "update" &&
    obj(x.args.patch).labelSingular === null
  )
    summary += " Clear the singular label for the selected locale.";
  if (
    x.ref.kind === "Taxonomy" &&
    x.method === "updateTerm" &&
    obj(x.args.patch).slug !== undefined &&
    !x.auto
  )
    summary =
      "Update this taxonomy term. Changing the slug can break links to the old archive URL.";
  if (x.ref.kind === "Taxonomy" && x.method === "delete")
    summary =
      "Delete this taxonomy in every locale. EmDash permanently removes all its definitions, every term and all term assignments, including those on published entries.";
  if (x.ref.kind === "Taxonomy" && x.method === "deleteTerm")
    summary =
      "Delete this term. If this is the last locale variant, EmDash removes every assignment to the term across the site, including on published entries.";
  if (x.ref.kind === "Byline" && x.method === "update" && obj(x.args.patch).userId !== undefined)
    summary =
      "Update the user linked to this byline. Changing an existing link can remove inferred credits from the previous author’s published entries.";
  const bylineRename = x.previousBylineSlug && x.previousBylineSlug !== obj(x.args.patch).slug;
  if (bylineRename) summary += " Changing this slug can break links to the public author profile.";
  if (x.ref.kind === "Bylines" && x.method === "delete")
    summary =
      "Delete this byline. If this is the last locale variant, EmDash removes all credits to it and clears primary bylines across the site, including published entries.";
  if (x.ref.kind === "Users" && x.method === "setEnabled")
    summary = x.args.enabled
      ? "Re-enable this user. Previously revoked OAuth grants stay revoked."
      : "Disable this user and revoke all their OAuth grants, including those outside Workshop. Re-enabling the account does not restore these grants. Affected integrations must reconnect.";
  if (deletesComments(x))
    summary =
      "Permanently delete the selected comments and all their replies, including approved, pending, spam and trashed replies.";
  if (x.ref.kind === "Asset" && x.method === "replaceImage")
    summary =
      "Replace this image everywhere it is used, including published pages. EmDash resets the crop by clearing both focal coordinates on the selected asset.";
  const preview = buildDescription(summary).inline("Site", grant.origin);
  const { collection, folder, entry, id, locale } = x.ref;
  if (collection) preview.inline("Collection", collection);
  if (entry) preview.inline("Entry", entry);
  if (folder) preview.inline("Media folder", folder);
  if (x.taxonomyName) preview.inline("Taxonomy", x.taxonomyName);
  else if (x.ref.kind === "CollectionModel" && id) preview.inline("Collection slug", id);
  else if (id) preview.inline(words(x.ref.kind) + " ID", id);
  if (locale) preview.inline("Locale", locale);
  if (x.ref.kind === "Import" && x.method === "resumeAfterReview" && x.review) {
    const params = obj(x.review.params);
    preview.inline("Package digest", String(params.packageDigest));
    preview.inline("Plan digest", String(params.planDigest));
  }
  if (x.previousImage)
    preview.json("Current image", pick(x.previousImage, "size width height focalX focalY"));
  if (x.previousTaxonomyCollections !== undefined) {
    const next = obj(x.args.patch).collections;
    preview.json("Current visible collections", x.previousTaxonomyCollections);
    const removed = x.previousTaxonomyCollections.filter(
      (slug) => !Array.isArray(next) || !next.includes(slug),
    );
    if (removed.length) preview.json("Collection links to remove", removed);
  }
  if (x.previousColumns !== undefined) {
    const next = obj(obj(x.args.settings).admin).listColumns;
    if (x.previousColumns === null) preview.inline("Current columns", "EmDash defaults");
    else {
      preview.json("Current columns", x.previousColumns);
      const removed = x.previousColumns.filter(
        (slug) => !Array.isArray(next) || !next.includes(slug),
      );
      if (removed.length) preview.json("Columns to remove", removed);
    }
  }
  if (x.previousRedirect) preview.json("Current redirect", x.previousRedirect);
  if (x.previousDomain) preview.json("Current signup policy", x.previousDomain);
  if (x.previousUser) preview.json("Current user", x.previousUser);
  if (x.targetFingerprint) preview.inline("Target fingerprint", x.targetFingerprint);
  const scheduledAt = x.restoreScheduledAt ?? x.cancelScheduledAt;
  if (scheduledAt) preview.inline("Scheduled publication", scheduledAt);
  if (bylineRename && x.previousBylineSlug) preview.inline("Previous slug", x.previousBylineSlug);
  if (x.previousTerm) {
    preview.inline("Previous slug", x.previousTerm.slug);
    preview.inline("Term locale", x.previousTerm.locale);
  }
  if (x.method === "postComment") {
    const comment = obj(x.args.input);
    preview
      .inline("Author name", String(comment.authorName))
      .inline("Author email", String(comment.authorEmail))
      .verbatim("Public comment", String(comment.body));
    if (comment.parentId) preview.inline("Reply to", String(comment.parentId));
  } else {
    const values = Object.entries(x.args).filter(([, value]) => value !== undefined);
    for (const [key, value] of values) {
      if (x.method === "replaceImage" && key === "expectedVersion") continue;
      if (x.ref.kind === "WidgetArea" && x.method === "delete" && key === "expectedWidgetsVersion")
        continue;
      const label = words(key);
      const heading = label[0].toUpperCase() + label.slice(1);
      if (typeof value === "string") preview.verbatim(heading, value);
      else preview.json(heading, value);
    }
  }
  if (x.file) {
    const f = obj(x.args.file ?? {});
    preview.file("Attachment", {
      name: String(f.filename ?? x.args.path ?? "manifest.json"),
      mediaType: String(f.contentType ?? "application/octet-stream"),
      origin: "agent",
      size: x.file.size,
      sha256: x.file.digest,
    });
  }
  return {
    ...preview.finish(),
    title: kind.label,
    implementsRevert: false,
  };
}
