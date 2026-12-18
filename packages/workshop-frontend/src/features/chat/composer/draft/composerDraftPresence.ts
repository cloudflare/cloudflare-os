import { useEffect } from "react";

// The mounted composers holding a draft. A switch the user didn't ask for (a gadget's passive
// GadgetHost.openAgentChat) checks it, since switching chats remounts the composer, which drops
// its attachments.
const holders = new Set<object>();

/** Whether any mounted composer holds a draft: text, a command or attachments. */
export const anyComposerHasDraft = (): boolean => holders.size > 0;

/** Counts this composer in `anyComposerHasDraft()` while `hasDraft` is true. */
export const useComposerDraftPresence = (hasDraft: boolean): void => {
  useEffect(() => {
    if (!hasDraft) return;
    const holder = {};
    holders.add(holder);
    return () => {
      holders.delete(holder);
    };
  }, [hasDraft]);
};
