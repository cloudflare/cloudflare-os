import {
  Autocomplete, Field, h, MultiAutocomplete, Notice, RadioCards, Section, TextInput, type ConfiguratorUISpec,
} from "@gadgets/configurator-ui";
import type {
  ChatAppSpaceConfiguratorRpc, ChatAppSpaceConfiguratorValues,
} from "./chat-app-space-configurator-types";

// Must mirror `parseChatUrl` in resources.ts, and `validateChatBotName` and `parseChatBotAskers` in
// chat-names.ts, which are what actually mint the capability. This module is transpiled on its own
// and cannot import them, so `__tests__/configurator-url.test.ts` is what keeps the copies honest.
const URL_RE = /^https:\/\/chat\.google\.com\/app\/(room|dm)\/([A-Za-z0-9_-]{1,128})\/([^/?#]+)\/?$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 -]{0,39}$/;
const RESERVED_SLUGS: readonly string[] = ["help", "ask", "approve"];
const ASKER_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_ASKERS = 50;

type Values = ChatAppSpaceConfiguratorValues;
type AskerMode = "everyone" | "owner" | "selected";

function validName(name: string): boolean {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return NAME_RE.test(name) && !name.endsWith(" ") && !RESERVED_SLUGS.includes(slug);
}

/**
 * The conversation a picked value names: `dm:{id}`, the person's direct message with the app, where
 * nobody else could be allowed to prompt a gadget, or `room:{id}` (or a bare id) for any other.
 */
function parseSpaceChoice(raw?: string | null): { kind: "dm" | "room"; id: string } | null {
  const match = /^(?:(dm|room):)?([A-Za-z0-9_-]{1,128})$/.exec(raw ?? "");
  return match ? { kind: match[1] === "dm" ? "dm" : "room", id: match[2] } : null;
}

/** Who may prompt the gadget: anyone in a DM with the app, where no one else is. */
function askerMode(values: Values): AskerMode {
  const mode = values.askerMode;
  return parseSpaceChoice(values.spaceId)?.kind !== "dm" && (mode === "owner" || mode === "selected") ? mode : "everyone";
}

/** The people chosen, as distinct, sorted bare ids. */
const chosenAskers = (raw?: string | null) =>
  [...new Set((raw ?? "").split(",").map(id => id.trim()).filter(Boolean))].toSorted();

/** The URL `values` mint, canonical: two that mean the same mint the same. */
function canonicalUrl(values: Values): string {
  const choice = parseSpaceChoice(values.spaceId);
  const url = `https://chat.google.com/app/${choice?.kind ?? "room"}/${encodeURIComponent(choice?.id ?? "")}/${
    encodeURIComponent((values.displayName ?? "").trim())}`;
  const mode = askerMode(values);
  if (mode === "everyone") return url;
  // `?askers=` names no one besides the person.
  return `${url}?askers=${mode === "owner" ? "" : chosenAskers(values.askers).map(encodeURIComponent).join(",")}`;
}

/** The person's DM with the app, offered while the search is empty or matches its title. */
const APP_DM_TITLE = "Direct message with Cloudflare OS";
const offersAppDm = (query: string) => APP_DM_TITLE.toLowerCase().includes(query.trim().toLowerCase());

/**
 * What a resource URL names, `askers` absent when anyone may prompt, or null for one the server
 * would refuse. Its `/room/` or `/dm/` says nothing the server goes by: it asks Google.
 */
function fromUrl(resourceUrl: string): { kind: string; id: string; displayName: string; askers?: string[] } | null {
  try {
    const url = new URL(resourceUrl);
    const match = URL_RE.exec(`${url.origin}${url.pathname}`);
    const askers = url.searchParams.getAll("askers");
    if (!match || url.hash || url.username || url.password || askers.length > 1 ||
        [...url.searchParams.keys()].some(key => key !== "cls" && key !== "askers")) {
      return null;
    }
    const [, kind, id, name] = match;
    const parsed = { kind, id, displayName: decodeURIComponent(name) };
    if (askers.length === 0) return parsed;
    const ids = askers[0] === "" ? [] : askers[0].split(",");
    if (ids.length > MAX_ASKERS || !ids.every(asker => ASKER_RE.test(asker))) return null;
    return { ...parsed, askers: chosenAskers(askers[0]) };
  } catch {
    return null;
  }
}

/** Whether `id` is the person's direct message with the app, or undefined when that can't be told. */
async function isAppDm(ui: ChatAppSpaceConfiguratorRpc, id: string): Promise<boolean | undefined> {
  try {
    return (await ui.findAppDm()).some(option => option.value === `dm:${id}`);
  } catch {
    return undefined;
  }
}

/** `askers` less the person, always allowed, whom a URL may name too; as they are when that can't be told. */
async function withoutOwner(ui: ChatAppSpaceConfiguratorRpc, askers?: string[]): Promise<string[] | undefined> {
  if (!askers?.length) return askers;
  let self: string | undefined;
  try {
    self = await ui.connectedUserId();
  } catch {
    return askers;
  }
  return askers.filter(id => id !== self);
}

/** `options` less any repeated, by value. */
const distinct = <T extends { value: string }>(options: T[]) => [...new Map(options.map(option => [option.value, option])).values()];

/**
 * The options of both lookups, or, where one failed, those of the other if it found any, so that a
 * broken lookup hides nothing the other found; otherwise the failure, the second's first.
 */
async function eitherOptions<T>(first: Promise<T[]>, second: Promise<T[]>): Promise<T[]> {
  const settled = await Promise.allSettled([first, second]);
  const [a, b] = settled;
  if (a.status === "fulfilled" && b.status === "fulfilled") return [...a.value, ...b.value];
  for (const result of settled) if (result.status === "fulfilled" && result.value.length > 0) return result.value;
  throw (b.status === "rejected" ? b : a as PromiseRejectedResult).reason;
}

/** What the frame learned of a room's member list: Google Chat refused it, or it was too long to read whole. */
type RosterStatus = "unavailable" | "truncated";

/**
 * Each room's {@link RosterStatus}, per frame. Kept apart from the values, which a list's load
 * closes over as they were when it began, and which a late answer must not undo.
 */
const rosterStatusesByUi = new WeakMap<ChatAppSpaceConfiguratorRpc, Map<string, RosterStatus>>();

/** Record room `roomId`'s member list status, if any; the values to set, if that changed. */
function noteRoster(ui: ChatAppSpaceConfiguratorRpc, roomId: string, status?: RosterStatus): Values | undefined {
  const rooms = rosterStatusesByUi.get(ui) ?? new Map<string, RosterStatus>();
  rosterStatusesByUi.set(ui, rooms);
  if (rooms.get(roomId) === status) return undefined;
  if (status) rooms.set(roomId, status);
  else rooms.delete(roomId);
  const listed: Record<RosterStatus, string[]> = { unavailable: [], truncated: [] };
  for (const [room, has] of rooms) listed[has].push(room);
  return { rosterUnavailableSpaces: listed.unavailable.join(",") || null, rosterTruncatedSpaces: listed.truncated.join(",") || null };
}

/**
 * The values that picking `spaceId` changes. Who may prompt stays while the person searches or
 * looks at the DM, which allows anyone whatever they chose (see askerMode()), and on picking again
 * the room they were chosen in; in another room, who was chosen there is no one's to allow.
 */
function pickSpace(values: Values, spaceId: string | null): Values {
  if (spaceId === values.spaceId) return {};
  const next = parseSpaceChoice(spaceId);
  if (!next || next.kind === "dm" || next.id === values.askersSpaceId) return { spaceId };
  return { spaceId, askers: null, askersSpaceId: next.id };
}

function allowedPeopleDescription(chosen: number, rosterUnavailable: boolean, rosterTruncated: boolean): string {
  if (!rosterUnavailable) {
    const truncated = rosterTruncated ? " Search may not include everyone in this conversation." : "";
    return (chosen === 0 ? "Choose at least one person, or choose Only you."
      : chosen > MAX_ASKERS ? `${chosen} chosen. Choose at most ${MAX_ASKERS}.`
        : `${chosen} chosen. They and you can prompt this gadget.`) + truncated;
  }
  const refused = "Google Chat did not allow reading this conversation's member list.";
  return chosen === 0 ? `${refused} Choose Only you or Anyone instead.`
    : chosen > MAX_ASKERS ? `${refused} ${chosen} chosen; remove down to at most ${MAX_ASKERS}.`
      : `${refused} ${chosen} chosen; you can keep or remove them, or change access above.`;
}

export default {
  initial: {},
  async initialValuesFromResourceUrl({ resourceUrl, ui }) {
    const parsed = fromUrl(resourceUrl);
    if (!parsed) return {};
    // Unknown, only a `/dm/` URL letting anyone prompt is taken for the DM, where nobody else is.
    const dm = await isAppDm(ui, parsed.id) ?? (parsed.kind === "dm" && parsed.askers === undefined);
    const { id, displayName } = parsed;
    const askers = dm ? undefined : await withoutOwner(ui, parsed.askers);
    const values: Values = {
      spaceId: `${dm ? "dm" : "room"}:${id}`, displayName, askersSpaceId: dm ? null : id,
      ...askers === undefined ? { askerMode: "everyone", askers: null }
        : askers.length === 0 ? { askerMode: "owner", askers: null } : { askerMode: "selected", askers: askers.join(",") },
    };
    // Kept, so that saving what it already meant changes nothing (see resourceUrl()); not one the
    // server refuses, whose name saving trims.
    return validName(displayName)
      ? { ...values, originalUrl: resourceUrl, originalCanonicalUrl: canonicalUrl(values) }
      : values;
  },
  isReady({ values }) {
    if (!parseSpaceChoice(values.spaceId) || !validName((values.displayName ?? "").trim())) return false;
    if (askerMode(values) !== "selected") return true;
    const askers = chosenAskers(values.askers);
    return askers.length >= 1 && askers.length <= MAX_ASKERS && askers.every(asker => ASKER_RE.test(asker));
  },
  resourceUrl({ values }) {
    const url = canonicalUrl(values);
    // The URL being edited, as it was, while what it means is unchanged, so that saving rebinds nothing.
    return values.originalUrl && url === values.originalCanonicalUrl ? values.originalUrl : url;
  },
  render({ values, setValues, ui }) {
    const choice = parseSpaceChoice(values.spaceId);
    const mode = askerMode(values);
    const chosen = chosenAskers(values.askers).length;
    const who = mode === "everyone"
      ? "Anyone in this conversation can @mention Cloudflare OS to prompt this gadget, and everyone there sees its replies."
      : `${mode === "owner" ? "Only you" : "Only you and the people you choose below"} can @mention Cloudflare OS to prompt this gadget, but everyone in this conversation sees its replies and status messages.`;
    return <Section>
      <Notice tone="info">
        {`${who} The gadget can read every message in this conversation, whoever wrote it. If you turn on Always approve for its replies, they post without your review, including anything the gadget can read through its other connections. To change who can prompt it, or its name, later: turn off its hook before you edit this connection, then turn on its new hook. First add the Cloudflare OS app to the conversation in Google Chat.`}
      </Notice>
      <Field label="Conversation">
        <Autocomplete
          name="spaceId"
          value={values.spaceId}
          placeholder="Search by name, or paste a Chat URL or spaces/ID..."
          loadOptions={async query => offersAppDm(query)
            ? distinct(await eitherOptions(ui.findAppDm(), ui.listChatSpaces(query)))
            : ui.listChatSpaces(query)}
          onChange={spaceId => setValues(pickSpace(values, spaceId))}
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
      {choice && choice.kind !== "dm" && <Field
        label="Who can prompt this gadget"
        description="You are always allowed. Changing this later requires disabling the existing hook before editing this connection, then enabling the new hook."
      >
        <RadioCards
          value={mode}
          options={[
            {
              value: "everyone",
              title: "Anyone in this conversation",
              description: "Every person in this conversation can @mention Cloudflare OS to trigger this gadget.",
            },
            { value: "owner", title: "Only you", description: "Only you can prompt this gadget." },
            {
              value: "selected",
              title: "Only you and selected people",
              description: `Only you and up to ${MAX_ASKERS} people you pick below can prompt this gadget. Replies remain visible to the whole conversation.`,
            },
          ]}
          onChange={next => setValues({ askerMode: next })}
        />
      </Field>}
      {choice && mode === "selected" && <Field
        label="Allowed people"
        description={allowedPeopleDescription(chosen, (values.rosterUnavailableSpaces ?? "").split(",").includes(choice.id),
          (values.rosterTruncatedSpaces ?? "").split(",").includes(choice.id))}
      >
        <MultiAutocomplete
          name={`members:${choice.id}`}
          value={values.askers}
          placeholder="Search people in this conversation..."
          loadOptions={async query => {
            const roomId = choice.id;
            const { members, rosterUnavailable, rosterTruncated } = await ui.searchChatSpaceMembers(roomId, query);
            const change = noteRoster(ui, roomId, rosterUnavailable ? "unavailable" : rosterTruncated ? "truncated" : undefined);
            if (change) setValues(change);
            // Those already chosen stay, to keep or remove.
            if (rosterUnavailable) throw new Error("Google Chat did not allow reading this conversation's member list.");
            return members;
          }}
          resolveOptions={ids => ui.resolveChatSpaceMembers(choice.id, [...ids])}
          onChange={askers => setValues({ askers, askersSpaceId: choice.id })}
        />
      </Field>}
    </Section>;
  },
} satisfies ConfiguratorUISpec<ChatAppSpaceConfiguratorRpc, ChatAppSpaceConfiguratorValues>;
