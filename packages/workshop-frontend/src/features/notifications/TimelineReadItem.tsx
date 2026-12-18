import { useContext, type ReactNode } from "react";
import { Button, DropdownMenu } from "@cloudflare/kumo";
import { DotsThree } from "@phosphor-icons/react";
import { TimelineContext } from "./readTimelineContext";

/** One rendered work item, which may group several persisted timeline records. */
export const TimelineReadItem = ({
  start,
  end,
  unreadEnd = end,
  previousUnreadEnd = start - 1,
  children,
}: {
  start: number;
  end: number;
  unreadEnd?: number | null;
  previousUnreadEnd?: number;
  children: ReactNode;
}) => {
  const timeline = useContext(TimelineContext);
  // A streaming answer is not stored yet, so its range is NaN. It is still wrapped, so its frames
  // survive the answer being stored, but it has no sequence to read from.
  const stored = !Number.isNaN(start) && !Number.isNaN(end);
  return (
    <div
      className="group/read relative flow-root min-w-0"
      data-read-start={stored ? start : undefined}
      data-read-end={stored ? end : undefined}
      data-unread-through={stored ? unreadEnd ?? undefined : undefined}
    >
      {timeline?.divider !== undefined &&
        unreadEnd !== null &&
        previousUnreadEnd < timeline.divider &&
        unreadEnd >= timeline.divider && (
          <div
            role="separator"
            aria-label="New since your last visit"
            data-unread-divider
            className="my-4 flex items-center gap-3 text-xs font-medium text-kumo-brand"
          >
            <span className="h-px flex-1 bg-kumo-brand" />
            New
            <span className="h-px flex-1 bg-kumo-brand" />
          </div>
        )}
      {children}
      {timeline && (
        <div className="absolute right-0 top-0 opacity-100 focus-within:opacity-100 sm:opacity-0 sm:group-hover/read:opacity-100">
          <DropdownMenu>
            <DropdownMenu.Trigger
              render={
                <Button
                  variant="ghost"
                  size="xs"
                  shape="square"
                  aria-label="Read actions for this item"
                >
                  <DotsThree size={16} />
                </Button>
              }
            />
            <DropdownMenu.Content>
              <DropdownMenu.Item
                disabled={!stored || start > timeline.latestSequence}
                onClick={() => timeline.markUnread(start)}
              >
                Mark unread from here
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu>
        </div>
      )}
      <div data-read-through={stored ? end : undefined} className="h-px w-full" aria-hidden="true" />
    </div>
  );
};
