import {
  Button,
  DropdownMenu,
  Input,
  LayerCard,
  Loader,
  Text,
  Tooltip,
} from "@cloudflare/kumo";
import {
  Brain,
  FolderPlus,
  MagnifyingGlassIcon,
  PlusIcon,
  UploadSimple,
} from "@phosphor-icons/react";
import { useDeferredValue, useMemo, useState } from "react";
import type { ContextCollectionMetadata } from "../../src/context-types";
import { useContextApi } from "../bridge";
import { AddSkillDialog, type AddSkillTarget } from "./AddSkillDialog";
import { CreateCollectionDialog } from "./CreateCollectionDialog";
import {
  DeleteNavigatorNodeDialog,
  type NavigatorDeleteTarget,
} from "./DeleteNavigatorNodeDialog";
import { EditCollectionDialog } from "./EditCollectionDialog";
import { LeaveCollectionDialog } from "./LeaveCollectionDialog";
import { ShareCollectionDialog } from "./ShareCollectionDialog";
import { buildSkillNavigator, filterSkillNavigator } from "./skillNavigatorModel";
import { SkillsNavigatorTree } from "./SkillsNavigatorTree";
import { UploadSkillsDialog, type UploadSkillsTarget } from "./UploadSkillsDialog";
import { useSkillsNavigatorData } from "./useSkillsNavigatorData";

type SkillsNavigatorPageProps = {
  onSelectSkill: (collectionId: string, manifestPath: string) => void;
  onOpenCollection: (collectionId: string) => void;
  onOpenMemory: () => void;
};

export const SkillsNavigatorPage = ({
  onSelectSkill,
  onOpenCollection,
  onOpenMemory,
}: SkillsNavigatorPageProps) => {
  const context = useContextApi();
  const [reloadKey, setReloadKey] = useState(0);
  const {
    collections,
    collectionMetadata,
    collectionPermissions,
    documents,
    failedDocumentCollectionIds,
    retryDocumentCollection,
    writableCollectionIds,
    viewerInfo,
    status,
  } = useSkillsNavigatorData(context, reloadKey);
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);

  const [pendingAdd, setPendingAdd] = useState<AddSkillTarget | null>(null);
  const [pendingAddCollection, setPendingAddCollection] = useState(false);
  const [pendingUpload, setPendingUpload] = useState<UploadSkillsTarget | null>(null);
  const [pendingEditCollection, setPendingEditCollection] = useState<ContextCollectionMetadata | null>(null);
  const [pendingShare, setPendingShare] = useState<{ id: string; title: string } | null>(null);
  const [pendingLeave, setPendingLeave] = useState<{ id: string; title: string } | null>(null);
  const [pendingRemove, setPendingRemove] = useState<NavigatorDeleteTarget | null>(null);

  const writableCollections = useMemo(
    () => collections.filter((collection) => writableCollectionIds.has(collection.id)),
    [collections, writableCollectionIds],
  );

  const allSkills = useMemo(
    () => buildSkillNavigator(collections, documents),
    [collections, documents],
  );
  const navigator = filterSkillNavigator(allSkills, deferredQuery);

  const startAdd = (target: AddSkillTarget) => setPendingAdd(target);

  const startAddSkillFromMenu = () => {
    startAdd({ collectionId: "", directoryPath: "", collectionEditable: true });
  };

  const reload = () => setReloadKey((value) => value + 1);

  return (
    <main className="h-full overflow-y-auto bg-kumo-base px-5 py-8 sm:px-10 sm:py-10">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-5">
        <header className="flex items-start justify-between gap-4">
          <div>
            <Text as="h1" variant="heading" size="lg">Skills</Text>
            <Text variant="secondary" size="sm" DANGEROUS_className="mt-1 max-w-2xl">
              Skills your agents can use, organized by collection.
            </Text>
          </div>
          <Button variant="secondary" icon={<Brain size={16} />} onClick={onOpenMemory}>
            Memory
          </Button>
        </header>

        <div className="flex items-center gap-3">
          <div className="relative flex-1">
            <MagnifyingGlassIcon
              aria-hidden
              size={16}
              className="pointer-events-none absolute left-3 top-1/2 z-10 -translate-y-1/2 text-kumo-inactive"
            />
            <Input
              aria-label="Search skills"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search skills"
              className="w-full pl-9"
            />
          </div>
          <DropdownMenu>
            <DropdownMenu.Trigger
              render={(
                <Button variant="primary">
                  <PlusIcon size={16} weight="bold" />
                  Add
                </Button>
              )}
            />
            <DropdownMenu.Content align="end" sideOffset={6}>
              {writableCollections.length === 0 ? (
                <Tooltip
                  content="Add an editable collection before adding a skill."
                  render={(
                    <DropdownMenu.Item
                      icon={<PlusIcon className="size-3.25" />}
                      disabled
                    />
                  )}
                >
                  Add skill
                </Tooltip>
              ) : (
                <DropdownMenu.Item
                  icon={<PlusIcon className="size-3.25" />}
                  onClick={startAddSkillFromMenu}
                >
                  Add skill
                </DropdownMenu.Item>
              )}
              <DropdownMenu.Item
                icon={<FolderPlus className="size-3.25" />}
                onClick={() => setPendingAddCollection(true)}
              >
                Add collection
              </DropdownMenu.Item>
              <DropdownMenu.Separator />
              <DropdownMenu.Item
                icon={<UploadSimple className="size-3.25" />}
                disabled={writableCollections.length === 0}
                onClick={() => setPendingUpload({
                  collectionId: "",
                  directoryPath: "",
                  collectionEditable: true,
                })}
              >
                Upload skills
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu>
        </div>

        <div className="min-h-[240px]">
          {status === "loading" ? (
            <LayerCard
              role="status"
              aria-label="Loading skills"
              className="flex min-h-[240px] items-center justify-center bg-kumo-control p-1"
            >
              <Loader size="lg" />
            </LayerCard>
          ) : status === "error" ? (
            <LayerCard className="flex min-h-[240px] flex-col items-center justify-center gap-3 bg-kumo-control p-1">
              <Text variant="secondary" size="sm">Skills could not be loaded.</Text>
              <Button variant="secondary" onClick={reload}>Retry</Button>
            </LayerCard>
          ) : navigator.length > 0 ? (
            <SkillsNavigatorTree
              navigator={navigator}
              collectionMetadata={collectionMetadata}
              collectionPermissions={collectionPermissions}
              failedDocumentCollectionIds={failedDocumentCollectionIds}
              writableCollectionIds={writableCollectionIds}
              supportsGitCollections={viewerInfo.supportsGitCollections}
              expandAll={deferredQuery.trim().length > 0}
              onSelectSkill={onSelectSkill}
              onOpenCollection={onOpenCollection}
              onAddSkill={startAdd}
              onUploadSkills={setPendingUpload}
              onEditCollection={setPendingEditCollection}
              onShareCollection={setPendingShare}
              onLeaveCollection={setPendingLeave}
              onDelete={setPendingRemove}
              onRetryCollection={retryDocumentCollection}
              onChanged={reload}
            />
          ) : (
            <LayerCard className="flex min-h-[240px] items-center justify-center bg-kumo-control p-1">
              <Text variant="secondary" size="sm">
                {query.trim() ? "No skills match your search." : "No skills are available."}
              </Text>
            </LayerCard>
          )}
        </div>
      </div>

      {pendingAdd && (
        <AddSkillDialog
          target={pendingAdd}
          collections={collections}
          writableCollections={writableCollections}
          documents={documents}
          onAdded={reload}
          onClose={() => setPendingAdd(null)}
        />
      )}
      {pendingAddCollection && (
        <CreateCollectionDialog
          viewerInfo={viewerInfo}
          onCreated={reload}
          onClose={() => setPendingAddCollection(false)}
        />
      )}
      {pendingUpload && (
        <UploadSkillsDialog
          target={pendingUpload}
          collections={collections}
          writableCollections={writableCollections}
          documents={documents}
          onUploaded={reload}
          onClose={() => setPendingUpload(null)}
        />
      )}
      {pendingEditCollection && (
        <EditCollectionDialog
          collection={pendingEditCollection}
          supportsGitCollections={viewerInfo.supportsGitCollections}
          onUpdated={reload}
          onClose={() => setPendingEditCollection(null)}
        />
      )}
      {pendingShare && (
        <ShareCollectionDialog
          collection={pendingShare}
          onChanged={reload}
          onLeft={reload}
          onClose={() => setPendingShare(null)}
        />
      )}
      {pendingLeave && (
        <LeaveCollectionDialog
          collection={pendingLeave}
          onChanged={reload}
          onLeft={reload}
          onClose={() => setPendingLeave(null)}
        />
      )}
      {pendingRemove && (
        <DeleteNavigatorNodeDialog
          target={pendingRemove}
          onDeleted={reload}
          onClose={() => setPendingRemove(null)}
        />
      )}
    </main>
  );
};
