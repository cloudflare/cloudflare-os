import {
  Banner,
  Button,
  Empty,
  LayerCard,
  Loader,
  Meter,
  Switch,
  Text,
  useKumoToastManager,
} from "@cloudflare/kumo";
import { Brain, CaretLeft, PlusIcon, Warning } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import type { ContextMemory } from "../../src/context-types";
import { useContextApi } from "../bridge";
import { MemoryEntryForm } from "./MemoryEntryForm";
import { MemoryEntryRow } from "./MemoryEntryRow";
import { TurnOffMemoryDialog } from "./TurnOffMemoryDialog";

type MemoryPageProps = {
  onBack: () => void;
};

// The share of a limit past which the page warns that Memory is filling up.
const NEARLY_FULL = 0.9;

/** The account's Memory: its entries, how full it is, and the switch that turns it off. */
export const MemoryPage = ({ onBack }: MemoryPageProps) => {
  const context = useContextApi();
  const toasts = useKumoToastManager();
  const [reloadKey, setReloadKey] = useState(0);
  const [loaded, setLoaded] = useState<{ memory: ContextMemory } | "loading" | "error">("loading");
  // The new-entry form, with what it starts from. Null while it is closed.
  const [adding, setAdding] = useState<{ key: string; text: string } | null>(null);
  // The key of an entry that was removed elsewhere while it was being edited here.
  const [removedElsewhere, setRemovedElsewhere] = useState<string | null>(null);
  // Latest unsaved edit text for each row currently open for editing, so a list refresh from
  // another row's save or removal does not silently discard an edit whose row vanished elsewhere.
  const openEditsRef = useRef(new Map<string, string>());
  const [confirmingOff, setConfirmingOff] = useState(false);
  const [turningOn, setTurningOn] = useState(false);

  useEffect(() => {
    let cancelled = false;
    context.getMemory().then(
      (memory) => { if (!cancelled) setLoaded({ memory }); },
      () => { if (!cancelled) setLoaded("error"); },
    );
    return () => { cancelled = true; };
  }, [context, reloadKey]);

  const setMemory = (memory: ContextMemory) => setLoaded({ memory });

  const applyMemory = (next: ContextMemory) => {
    const present = new Set(next.entries.map((entry) => entry.key));
    let vanished: { key: string; text: string } | null = null;
    for (const [key, text] of openEditsRef.current) {
      if (!present.has(key)) {
        openEditsRef.current.delete(key);
        vanished ??= { key, text };
      }
    }
    setMemory(next);
    if (vanished !== null) {
      setRemovedElsewhere(vanished.key);
      setAdding(vanished);
    }
  };

  const closeAdding = () => {
    setAdding(null);
    setRemovedElsewhere(null);
  };
  const turnOn = async () => {
    if (turningOn) return;
    setTurningOn(true);
    try {
      setMemory(await context.setMemoryOn(true));
    } catch (error) {
      toasts.add({
        title: error instanceof Error ? error.message : "Memory could not be turned on.",
        variant: "error",
      });
    } finally {
      setTurningOn(false);
    }
  };

  const memory = typeof loaded === "string" ? null : loaded.memory;
  const length = memory ? memory.entries.reduce((sum, entry) => sum + entry.text.length, 0) : 0;
  const nearlyFull = memory !== null && (
    memory.entries.length >= memory.limits.entries * NEARLY_FULL
    || length >= memory.limits.totalLength * NEARLY_FULL);

  return (
    <main className="h-full overflow-y-auto bg-kumo-base px-5 py-8 sm:px-10 sm:py-10">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-5">
        <div>
          <Button variant="ghost" size="sm" icon={<CaretLeft size={14} />} onClick={onBack}
            className="-ml-2">
            Context &amp; Skills
          </Button>
        </div>
        <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
          <div className="min-w-0 flex-1 basis-80">
            <Text as="h1" variant="heading" size="lg">Memory</Text>
            <Text variant="secondary" size="sm" DANGEROUS_className="mt-1 max-w-2xl">
              A short list of facts about you. Your agents add to it when you approve, and it is
              loaded into your own chats in every workspace you own, never into a workspace
              someone else can open.
            </Text>
          </div>
          {memory && (
            <Switch
              label={memory.on ? "On" : "Off"}
              aria-label="Memory"
              controlFirst={false}
              checked={memory.on}
              disabled={turningOn}
              onCheckedChange={(on) => {
                if (on) void turnOn();
                else setConfirmingOff(true);
              }}
            />
          )}
        </header>

        {loaded === "loading" ? (
          <LayerCard
            role="status"
            aria-label="Loading Memory"
            className="flex min-h-[240px] items-center justify-center bg-kumo-control p-1"
          >
            <Loader size="lg" />
          </LayerCard>
        ) : !memory ? (
          <LayerCard className="flex min-h-[240px] flex-col items-center justify-center gap-3 bg-kumo-control p-1">
            <Text variant="secondary" size="sm">Memory could not be loaded.</Text>
            <Button
              variant="secondary"
              onClick={() => {
                setLoaded("loading");
                setReloadKey((value) => value + 1);
              }}
            >
              Retry
            </Button>
          </LayerCard>
        ) : !memory.on ? (
          <Empty
            icon={<Brain size={40} className="text-kumo-inactive" />}
            title="Memory is off"
            description="Nothing is kept, and your agents save nothing. Turning it on starts a new, empty list."
            contents={(
              <Button variant="primary" loading={turningOn} onClick={() => void turnOn()}>
                Turn on Memory
              </Button>
            )}
          />
        ) : (
          <>
            <LayerCard className="flex flex-col gap-4 bg-kumo-control p-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <Meter
                  label="Entries"
                  value={memory.entries.length}
                  max={memory.limits.entries}
                  customValue={`${memory.entries.length} / ${memory.limits.entries}`}
                />
                <Meter
                  label="Characters in all entries"
                  value={length}
                  max={memory.limits.totalLength}
                  customValue={`${length.toLocaleString()} / ${memory.limits.totalLength.toLocaleString()}`}
                />
              </div>
              <Text variant="secondary" size="xs">
                One entry holds up to {memory.limits.entryLength.toLocaleString()} characters.
              </Text>
              {nearlyFull && (
                <Banner
                  variant="alert"
                  size="sm"
                  icon={<Warning weight="fill" />}
                  title="Memory is almost full"
                  description="Once it is full, saves fail until you remove or shorten entries."
                />
              )}
            </LayerCard>

            <Text variant="secondary" size="sm">
              Whether your agents' saves wait for your approval is set from an approval card or
              the Activity panel of any workspace.
            </Text>

            <section className="flex flex-col gap-3" aria-label="Entries">
              <div className="flex items-center justify-between gap-3">
                <Text as="h2" variant="heading">Entries</Text>
                <Button
                  variant="primary"
                  icon={<PlusIcon size={16} weight="bold" />}
                  disabled={adding !== null}
                  onClick={() => setAdding({ key: "", text: "" })}
                >
                  Add entry
                </Button>
              </div>

              {removedElsewhere !== null && (
                <Banner
                  variant="alert"
                  size="sm"
                  icon={<Warning weight="fill" />}
                  title="The entry you were editing was removed somewhere else"
                  description="Your change was not saved. Your text is below: add it to save it as a new entry."
                />
              )}
              {adding && (
                <LayerCard className="bg-kumo-control p-4">
                  <MemoryEntryForm
                    // A second removal elsewhere starts the form again from that entry.
                    key={removedElsewhere ?? ""}
                    limits={memory.limits}
                    asksForKey
                    initialKey={adding.key}
                    initialText={adding.text}
                    submitLabel="Add entry"
                    onSubmit={async (text, key) => {
                      const next = await context.addMemoryEntry(text, key);
                      closeAdding();
                      applyMemory(next);
                    }}
                    onCancel={closeAdding}
                  />
                </LayerCard>
              )}

              {memory.entries.length > 0 ? (
                <LayerCard className="bg-kumo-control p-0">
                  <ul className="m-0 list-none divide-y divide-kumo-line p-0">
                    {memory.entries.map((entry) => (
                      <MemoryEntryRow
                        key={entry.key}
                        entry={entry}
                        limits={memory.limits}
                        onChanged={applyMemory}
                        onEditDraft={(text) => {
                          if (text === null) openEditsRef.current.delete(entry.key);
                          else openEditsRef.current.set(entry.key, text);
                        }}
                        onRemovedElsewhere={(text) => {
                          setRemovedElsewhere(entry.key);
                          setAdding({ key: entry.key, text });
                        }}
                      />
                    ))}
                  </ul>
                </LayerCard>
              ) : !adding && (
                <Empty
                  size="sm"
                  icon={<Brain size={32} className="text-kumo-inactive" />}
                  title="Nothing in Memory yet"
                  description="Ask an agent to remember something about you, type /remember in a chat, or add an entry here."
                />
              )}
            </section>
          </>
        )}
      </div>

      {confirmingOff && (
        <TurnOffMemoryDialog
          onTurnedOff={(next) => {
            openEditsRef.current.clear();
            closeAdding();
            setMemory(next);
          }}
          onClose={() => setConfirmingOff(false)}
        />
      )}
    </main>
  );
};
