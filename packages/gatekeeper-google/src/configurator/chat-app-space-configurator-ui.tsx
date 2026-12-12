import { Autocomplete, Field, h, Notice, Section, TextInput, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type {
  ChatAppSpaceConfiguratorRpc, ChatAppSpaceConfiguratorValues,
} from "./chat-app-space-configurator-types";

// Must mirror `parseChatUrl` in resources.ts and `validateChatBotName` in chat-names.ts, which are
// what actually mint the capability. This module is transpiled on its own and cannot import them,
// so `__tests__/configurator-url.test.ts` is what keeps the copies honest.
const URL_RE = /^https:\/\/chat\.google\.com\/app\/(?:room|dm)\/([A-Za-z0-9_-]{1,128})\/([^/?#]+)\/?$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 -]{0,39}$/;
const RESERVED_SLUGS: readonly string[] = ["help", "ask", "approve"];

function validName(name: string): boolean {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return NAME_RE.test(name) && !name.endsWith(" ") && !RESERVED_SLUGS.includes(slug);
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
    validName((values.displayName ?? "").trim()),
  resourceUrl: ({ values }) =>
    `https://chat.google.com/app/room/${encodeURIComponent(values.spaceId ?? "")}/${encodeURIComponent((values.displayName ?? "").trim())}`,
  initialValuesFromResourceUrl: ({ resourceUrl }) => fromUrl(resourceUrl),
  render({ values, setValues, ui }) {
    return <Section>
      <Notice tone="info">
        Anyone in this conversation can @mention Cloudflare OS to prompt this gadget, and everyone there sees its replies. If you turn on Always approve for its replies, they post without your review, including anything the gadget can read through its other connections. First add the Cloudflare OS app to the conversation in Google Chat.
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
        description="Shown on the first line of every reply. People address this gadget as `name:` when several gadgets answer here."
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
