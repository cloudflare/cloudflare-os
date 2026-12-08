import { Autocomplete, Field, h, Notice, Section, TextInput, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type {
  ChatAppSpaceConfiguratorRpc, ChatAppSpaceConfiguratorValues,
} from "./chat-app-space-configurator-types";

// Must mirror `parseChatUrl` in resources.ts and `validateChatBotName` in chat-names.ts, which are
// what actually mint the capability. This module is transpiled on its own and cannot import them,
// so `__tests__/configurator-url.test.ts` is what keeps the copies honest.
const URL_RE = /^https:\/\/chat\.google\.com\/app\/(?:room|dm)\/([A-Za-z0-9_-]{1,128})\/([^/?#]+)\/?$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 -]{0,39}$/;
const RESERVED_SLUGS: readonly string[] = ["help", "ask", "approve", "new", "update", "platform"];

const slugOf = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** Why the server would refuse `name`, in its words, or undefined when it accepts it. */
function nameProblem(name: string): string | undefined {
  if (!NAME_RE.test(name) || name.endsWith(" ")) return "Show in Chat as must be 1 to 40 letters, digits, spaces or hyphens.";
  if (RESERVED_SLUGS.includes(slugOf(name))) {
    return `${new Intl.ListFormat("en").format(RESERVED_SLUGS.map(slug => `"${slug}"`))} are reserved. Choose another name.`;
  }
}

/** The person's DM with the app, offered while the search is empty or matches its title. */
const APP_DM_TITLE = "Direct message with Cloudflare OS";
const offersAppDm = (query: string) => APP_DM_TITLE.toLowerCase().includes(query.trim().toLowerCase());

function fromUrl(resourceUrl: string): ChatAppSpaceConfiguratorValues {
  const match = URL_RE.exec(resourceUrl);
  if (!match) return {};
  try {
    return { spaceId: match[1], displayName: decodeURIComponent(match[2]) };
  } catch {
    return {};
  }
}

export default {
  initial: {},
  isReady: ({ values }) => typeof values.spaceId === "string" && values.spaceId.length > 0 &&
    nameProblem((values.displayName ?? "").trim()) === undefined,
  resourceUrl: ({ values }) =>
    `https://chat.google.com/app/room/${encodeURIComponent(values.spaceId ?? "")}/${encodeURIComponent((values.displayName ?? "").trim())}`,
  initialValuesFromResourceUrl: ({ resourceUrl }) => fromUrl(resourceUrl),
  render({ values, setValues, ui }) {
    const name = (values.displayName ?? "").trim();
    return <Section>
      <Notice tone="info">
        Anyone in this conversation can @mention Cloudflare OS to prompt this gadget, and everyone there sees its replies. They follow your Workshop's approval settings, so they may post without your review, including anything the gadget can read through its other connections. First add the Cloudflare OS app to the conversation in Google Chat.
      </Notice>
      <Field label="Conversation">
        <Autocomplete
          name="spaceId"
          value={values.spaceId}
          placeholder="Search by name, or paste a Chat URL or spaces/ID..."
          loadOptions={async query => [...(offersAppDm(query) ? await ui.findAppDm() : []), ...await ui.listChatSpaces(query)]}
          onChange={spaceId => setValues({ spaceId })}
        />
      </Field>
      <Field
        label="Show in Chat as"
        description={`Shown with your Google name on the first line of every reply, as "${name.trim() || "Deploy Bot"} \u00b7 Your Name's gadget". ${nameProblem(name) ??
          `People address this gadget as \`${slugOf(name)}:\` when several gadgets answer here.`}`}
      >
        <TextInput
          name="displayName"
          value={values.displayName}
          placeholder="Deploy Status"
          onChange={displayName => setValues({ displayName })}
        />
      </Field>
    </Section>;
  },
} satisfies ConfiguratorUISpec<ChatAppSpaceConfiguratorRpc, ChatAppSpaceConfiguratorValues>;
