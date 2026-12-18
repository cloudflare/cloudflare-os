import { createFileRoute } from "@tanstack/react-router";
import { homePromptFromSearch } from "../homePrompt";
import { NewChatPage } from "../pages/new-chat/NewChatPage";

type NewChatSearch = {
  /** Seeds the composer once (a gatekeeper app's `openPrompt()`). */
  prompt?: string;
  /** The project the chat starts in, by workspace id; "No project" when absent. */
  project?: string;
  // The native app's sign-in handoff, which the root route handles before this page renders.
  cfos_native_state?: string;
  cfos_native_key?: string;
};

export const Route = createFileRoute("/")({
  component: NewChatRoute,
  validateSearch: (search: Record<string, unknown>): NewChatSearch => ({
    prompt: homePromptFromSearch(search.prompt),
    project: typeof search.project === "string" && search.project ? search.project : undefined,
    cfos_native_state: typeof search.cfos_native_state === "string"
      ? search.cfos_native_state : undefined,
    cfos_native_key: typeof search.cfos_native_key === "string"
      ? search.cfos_native_key : undefined,
  }),
});

function NewChatRoute() {
  const { prompt, project } = Route.useSearch();
  return <NewChatPage prompt={prompt} project={project} />;
}
