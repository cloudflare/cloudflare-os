import { Button, Dialog, Text, useKumoToastManager } from "@cloudflare/kumo";
import { X } from "@phosphor-icons/react";
import { useState } from "react";
import type { ContextMemory } from "../../src/context-types";
import { useContextApi } from "../bridge";
import { useMutationDialog } from "../skills/useMutationDialog";

type TurnOffMemoryDialogProps = {
  onTurnedOff: (memory: ContextMemory) => void;
  onClose: () => void;
};

/** Confirms turning Memory off, which deletes the list. */
export const TurnOffMemoryDialog = ({ onTurnedOff, onClose }: TurnOffMemoryDialogProps) => {
  const context = useContextApi();
  const toasts = useKumoToastManager();
  const [turningOff, setTurningOff] = useState(false);
  const dialog = useMutationDialog(turningOff, onClose);

  const turnOff = async () => {
    if (turningOff) return;
    setTurningOff(true);
    try {
      onTurnedOff(await context.setMemoryOn(false));
      dialog.closeAfterSuccess();
    } catch (error) {
      toasts.add({
        title: error instanceof Error ? error.message : "Memory could not be turned off.",
        variant: "error",
      });
    } finally {
      setTurningOff(false);
    }
  };

  return (
    <Dialog.Root
      open={dialog.open}
      onOpenChange={(open) => { if (!open) dialog.requestClose(); }}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
    >
      <Dialog className="p-0 sm:w-[440px]" size="sm">
        <div className="flex items-center justify-between gap-4 border-b border-kumo-line px-4 py-4 sm:px-6">
          <Dialog.Title className="text-[17px] leading-6 font-medium tracking-[-0.35px] text-kumo-default">
            Turn off Memory
          </Dialog.Title>
          <Dialog.Close
            disabled={turningOff}
            render={(props) => (
              <Button {...props} variant="ghost" shape="square" aria-label="Close">
                <X size={18} />
              </Button>
            )}
          />
        </div>
        <div className="flex flex-col gap-3 px-4 py-5 sm:px-6">
          <Text size="sm" variant="secondary">
            This deletes the list. It cannot be undone, and saves still waiting for your approval
            will fail.
          </Text>
          <Text size="sm" variant="secondary">
            Chats keep what they already loaded, and each workspace's activity log keeps its
            Memory actions, with the text they showed.
          </Text>
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-kumo-line px-4 py-3 sm:px-6">
          <Button variant="secondary" onClick={dialog.requestClose} disabled={turningOff}>Cancel</Button>
          <Button variant="destructive" onClick={() => void turnOff()} loading={turningOff}>
            Turn off and delete
          </Button>
        </div>
      </Dialog>
    </Dialog.Root>
  );
};
