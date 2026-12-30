import {
  Autocomplete, Field, h, MultiAutocomplete, Notice, RadioCards, Section, TextInput, type ConfiguratorUISpec,
} from "@gadgets/configurator-ui";
import type {
  ChatAppSpaceConfiguratorRpc, ChatAppSpaceConfiguratorValues, ChatSpaceMembersResult,
} from "./chat-app-space-configurator-types";

// Must mirror `parseChatUrl` in resources.ts, and `validateChatBotName` and `parseChatBotAskers` in
// chat-names.ts, which are what actually mint the capability. This module is transpiled on its own
// and cannot import them, so `__tests__/configurator-url.test.ts` is what keeps the copies honest.
const URL_RE = /^https:\/\/chat\.google\.com\/app\/(room|dm)\/([^/?#]+)\/([^/?#]+)\/?$/;
const SPACE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 -]{0,39}$/;
const RESERVED_SLUGS: readonly string[] = ["help", "ask", "approve", "new", "update", "platform"];
const ASKER_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_ASKERS = 50;

type Values = ChatAppSpaceConfiguratorValues;
type AskerMode = "everyone" | "owner" | "selected";

const slugOf = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** Why the server would refuse `name`, in its words, or undefined when it accepts it. */
function nameProblem(name: string): string | undefined {
  if (!NAME_RE.test(name) || name.endsWith(" ")) return "Show in Chat as must be 1 to 40 letters, digits, spaces or hyphens.";
  if (RESERVED_SLUGS.includes(slugOf(name))) {
    return `${new Intl.ListFormat("en").format(RESERVED_SLUGS.map(slug => `"${slug}"`))} are reserved. Choose another name.`;
  }
}

/**
 * The conversation a picked value names: `dm:{id}`, the person's direct message with the app, where
 * nobody else could be allowed to prompt a gadget, or `room:{id}` (or a bare id) for any other.
 */
function parseSpaceChoice(raw?: string | null): { kind: "dm" | "room"; id: string } | null {
  const match = /^(?:(dm|room):)?([A-Za-z0-9_-]{1,128})$/.exec(raw ?? "");
  return match ? { kind: match[1] === "dm" ? "dm" : "room", id: match[2] } : null;
}

/** Whether every message in the room picked prompts the gadget, which the person's DM with the app always has. */
const listensToAll = (values: Values) => parseSpaceChoice(values.spaceId)?.kind !== "dm" && values.mode === "all";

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
  const askers = askerMode(values);
  const query = [
    // `?askers=` names no one besides the person.
    ...(askers === "everyone" ? []
      : [`askers=${askers === "owner" ? "" : chosenAskers(values.askers).map(encodeURIComponent).join(",")}`]),
    ...(listensToAll(values) ? ["mode=all"] : []),
  ].join("&");
  return query ? `${url}?${query}` : url;
}

/** The person's DM with the app, offered while the search is empty or matches its title. */
const APP_DM_TITLE = "Direct message with Cloudflare OS";
const offersAppDm = (query: string) => APP_DM_TITLE.toLowerCase().includes(query.trim().toLowerCase());

/**
 * What a resource URL names, `askers` absent when anyone may prompt. Its `kind`, `/room/` or `/dm/`,
 * says nothing the server goes by: it asks Google. `mode` is set for one Always listening.
 */
type SavedUrl = { kind: string; id: string; displayName: string; askers?: string[]; mode?: "all" };

/** What `resourceUrl` names, or null for one the server would refuse. */
function fromUrl(resourceUrl: string): SavedUrl | null {
  try {
    const url = new URL(resourceUrl);
    const match = URL_RE.exec(`${url.origin}${url.pathname}`);
    const askers = url.searchParams.getAll("askers");
    const mode = url.searchParams.getAll("mode");
    if (!match || url.hash || url.username || url.password || askers.length > 1 || mode.length > 1 ||
        [...url.searchParams.keys()].some(key => key !== "cls" && key !== "askers" && key !== "mode")) {
      return null;
    }
    const [, kind, rawId, name] = match;
    if (mode.length === 1 && (mode[0] !== "all" || kind === "dm")) return null;
    // Decoded before it is checked, as the server does; a malformed escape throws, so is refused.
    const id = decodeURIComponent(rawId);
    if (!SPACE_ID_RE.test(id)) return null;
    const parsed: SavedUrl = { kind, id, displayName: decodeURIComponent(name), ...(mode.length === 1 ? { mode: "all" } : {}) };
    if (askers.length === 0) return parsed;
    const ids = askers[0] === "" ? [] : askers[0].split(",");
    if (ids.length > MAX_ASKERS || !ids.every(asker => ASKER_RE.test(asker))) return null;
    return { ...parsed, askers: chosenAskers(askers[0]) };
  } catch {
    return null;
  }
}

/**
 * Whether a URL names the person's direct message with the app, or undefined when that can't be
 * told. The app's DM, slow to look up, is asked for only where the URL says so, or, as an old
 * `/room/` one may name it too, once no room is found: Edit's first render waits for this.
 */
async function isAppDm(ui: ChatAppSpaceConfiguratorRpc, { kind, id }: SavedUrl): Promise<boolean | undefined> {
  try {
    const found = await (kind === "dm" ? ui.findAppDm() : ui.listChatSpaces(`spaces/${id}`));
    return found.some(option => option.value === `dm:${id}`);
  } catch {
    return undefined;
  }
}

/**
 * Whether the deployment can offer Always listening, as a value to start the form with. Where that
 * can't be told, it is offered: the server refuses it all the same.
 */
async function listenOffer(ui: ChatAppSpaceConfiguratorRpc): Promise<Values> {
  try {
    return await ui.listenAvailable() ? {} : { listenUnavailable: "yes" };
  } catch {
    return {};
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

/**
 * What the frame learned of a room's member list: Google Chat refused it, it was too long to read
 * whole, or it was not read, as the room allows people outside the organization.
 */
type RosterStatus = "unavailable" | "truncated" | "external";

/**
 * A room's {@link RosterStatus}, if any, with how many times its members were `asked` for, and
 * which of those times `status` is from.
 */
type RoomNote = { status?: RosterStatus; asked: number; from: number };

/**
 * Each room's {@link RoomNote}, per frame. Kept apart from the values, which a list's load closes
 * over as they were when it began, and which a late answer must not undo.
 */
const roomNotesByUi = new WeakMap<ChatAppSpaceConfiguratorRpc, Map<string, RoomNote>>();

/**
 * The people `asking`, a search or lookup just begun in room `roomId`, finds, noting what its member
 * list lacks, unless one begun later has: none, where Google Chat refused it or the room can't be
 * connected, which a Notice says; those already chosen stay, to keep or remove.
 */
async function notedMembers(
  ui: ChatAppSpaceConfiguratorRpc, setValues: (values: Values) => void, roomId: string, asking: Promise<ChatSpaceMembersResult>,
): Promise<ChatSpaceMembersResult["members"]> {
  const rooms = roomNotesByUi.get(ui) ?? new Map<string, RoomNote>();
  roomNotesByUi.set(ui, rooms);
  const note = rooms.get(roomId) ?? { asked: 0, from: 0 };
  rooms.set(roomId, note);
  const turn = ++note.asked;
  const { members, rosterUnavailable, rosterTruncated, externalUsersAllowed } = await asking;
  if (turn < note.from) return members;
  note.from = turn;
  const status = externalUsersAllowed ? "external" : rosterUnavailable ? "unavailable" : rosterTruncated ? "truncated" : undefined;
  if (note.status === status) return members;
  note.status = status;
  const having = (wanted: RosterStatus) =>
    [...rooms].flatMap(([room, { status: has }]) => has === wanted ? [room] : []).join(",") || null;
  setValues({
    rosterUnavailableSpaces: having("unavailable"), rosterTruncatedSpaces: having("truncated"), externalSpaces: having("external"),
  });
  return members;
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

function allowedPeopleDescription(chosen: number): string {
  return chosen === 0 ? "Choose at least one person, or choose Only you."
    : chosen > MAX_ASKERS ? `${chosen} chosen. Choose at most ${MAX_ASKERS}.`
      : `${chosen} chosen. They and you can prompt this gadget.`;
}

/**
 * What the room's member list lacks, learned only once a search, or the lookup of those already
 * chosen, answers: told in a Notice, which the frame announces without moving focus, unlike a
 * field's description.
 */
function rosterNotice(values: Values, roomId: string): string | undefined {
  if ((values.rosterUnavailableSpaces ?? "").split(",").includes(roomId)) {
    return "Google Chat did not allow reading this conversation's member list, so it can't be searched. " +
      "You can keep or remove the people already chosen, or change who can prompt above.";
  }
  if ((values.rosterTruncatedSpaces ?? "").split(",").includes(roomId)) {
    return "Search may not include everyone in this conversation.";
  }
}

/** Who prompts the gadget, how, and who sees what comes of it. */
function promptingCopy(values: Values): string {
  const mode = askerMode(values);
  const chosen = mode === "owner" ? "you" : "you and the people you choose below";
  if (listensToAll(values)) {
    return `${mode === "everyone" ? "Every message people write in this conversation prompts this gadget"
      : `Every message ${chosen} write in this conversation prompts this gadget`}, and everyone there sees its replies.`;
  }
  return mode === "everyone"
    ? "Anyone in this conversation can @mention Cloudflare OS to prompt this gadget, and everyone there sees its replies."
    : `Only ${chosen} can @mention Cloudflare OS to prompt this gadget, but everyone in this conversation sees its replies and status messages.`;
}

const LISTEN_WARNING = "Always listening wakes this gadget on every message people write in this conversation, not just " +
  "@mentions. That costs more, and makes false positives and unwanted replies more likely. Its replies follow your " +
  "Workshop's approval policy, so they may post automatically without your review. Choose it only if the gadget must " +
  "see messages nobody addresses to it; When @mentioned suits most gadgets. When it answers, who can prompt it and its " +
  "name can't be edited once connected: to change them, connect again.";
const LISTEN_UNAVAILABLE = "Always listening is not available, as this deployment does not receive Google Chat events. This " +
  "connection stays set to it, and hears nothing meanwhile. Choose When @mentioned to change it.";

/** Whether the room picked is known to allow people outside the organization, which the server refuses to connect. */
function isExternalRoom(values: Values): boolean {
  const choice = parseSpaceChoice(values.spaceId);
  return choice?.kind === "room" && (values.externalSpaces ?? "").split(",").includes(choice.id);
}

export default {
  initial: {},
  initialValuesWithoutResourceUrl: ({ ui }) => listenOffer(ui),
  async initialValuesFromResourceUrl({ resourceUrl, ui }) {
    const offering = listenOffer(ui);
    const parsed = fromUrl(resourceUrl);
    if (!parsed) return offering;
    // Unknown, only a `/dm/` URL letting anyone prompt is taken for the DM, where nobody else is.
    const dm = await isAppDm(ui, parsed) ?? (parsed.kind === "dm" && parsed.askers === undefined);
    const { id, displayName, mode } = parsed;
    const askers = dm ? undefined : await withoutOwner(ui, parsed.askers);
    const values: Values = {
      spaceId: `${dm ? "dm" : "room"}:${id}`, displayName, askersSpaceId: dm ? null : id,
      ...await offering, ...(mode && !dm ? { mode } : {}),
      ...askers === undefined ? { askerMode: "everyone", askers: null }
        : askers.length === 0 ? { askerMode: "owner", askers: null } : { askerMode: "selected", askers: askers.join(",") },
    };
    // Kept, so that saving what it already meant changes nothing (see resourceUrl()); not one the
    // server refuses, whose name saving trims, or which has the DM Always listening.
    return nameProblem(displayName) === undefined && !(dm && mode)
      ? { ...values, originalUrl: resourceUrl, originalCanonicalUrl: canonicalUrl(values) }
      : values;
  },
  isReady({ values }) {
    if (!parseSpaceChoice(values.spaceId) || isExternalRoom(values) || (listensToAll(values) && values.listenUnavailable) ||
        nameProblem((values.displayName ?? "").trim()) !== undefined) return false;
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
    const name = (values.displayName ?? "").trim();
    const choice = parseSpaceChoice(values.spaceId);
    const mode = askerMode(values);
    const listens = listensToAll(values);
    const unavailable = !!values.listenUnavailable;
    // Never one disabled, so none where a saved connection's can no longer be offered.
    const answering = unavailable ? null : "all";
    const chosen = chosenAskers(values.askers).length;
    const roomNotice = isExternalRoom(values)
      ? "This conversation allows people outside your organization, so a gadget can't answer in it. Pick another conversation."
      : choice && mode === "selected" ? rosterNotice(values, choice.id) : undefined;
    return <Section>
      <Notice tone="info">
        {`${promptingCopy(values)} They follow your Workshop's approval settings, so they may post without your review, including anything the gadget can read through its other connections. Who can prompt it limits only which messages reach the gadget, not which messages it can read here. Who can prompt it and its name are fixed once its hook is on: editing this connection leaves that hook as it was, and turning it on again brings back what it had. To change them, turn off its hook and remove this connection, then connect again and have the gadget subscribe on the new connection. First add the Cloudflare OS app to the conversation in Google Chat.`}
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
      {choice && choice.kind !== "dm" && <Field
        label="When this gadget answers"
        description="Fixed once the gadget's hook is on: to change it, turn off the hook and connect again."
      >
        <RadioCards
          value={listens ? answering : "mention"}
          options={[
            {
              value: "mention",
              title: "When @mentioned",
              description: "Only messages that @mention Cloudflare OS prompt this gadget.",
            },
            {
              value: "all",
              title: "Always listening",
              description: unavailable ? "Not available: this deployment does not receive Google Chat events."
                : "Every message people write here prompts this gadget. It decides which to answer.",
              disabled: unavailable,
            },
          ]}
          onChange={next => setValues({ mode: next === "all" ? "all" : null })}
        />
      </Field>}
      {listens && <Notice tone={unavailable ? "error" : "info"}>{unavailable ? LISTEN_UNAVAILABLE : LISTEN_WARNING}</Notice>}
      {choice && choice.kind !== "dm" && <Field
        label="Who can prompt this gadget"
        description="You are always allowed. Fixed once the gadget's hook is on: to change it, turn off the hook and connect again."
      >
        <RadioCards
          value={mode}
          options={[
            {
              value: "everyone",
              title: "Anyone in this conversation",
              description: listens ? "Every person's messages in this conversation prompt this gadget."
                : "Every person in this conversation can @mention Cloudflare OS to trigger this gadget.",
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
      {choice && mode === "selected" && <Field label="Allowed people" description={allowedPeopleDescription(chosen)}>
        <MultiAutocomplete
          name={`members:${choice.id}`}
          value={values.askers}
          placeholder="Search people in this conversation..."
          loadOptions={query => notedMembers(ui, setValues, choice.id, ui.searchChatSpaceMembers(choice.id, query))}
          resolveOptions={ids => notedMembers(ui, setValues, choice.id, ui.resolveChatSpaceMembers(choice.id, [...ids]))}
          onChange={askers => setValues({ askers, askersSpaceId: choice.id })}
        />
      </Field>}
      {roomNotice && <Notice tone="info">{roomNotice}</Notice>}
    </Section>;
  },
} satisfies ConfiguratorUISpec<ChatAppSpaceConfiguratorRpc, ChatAppSpaceConfiguratorValues>;
