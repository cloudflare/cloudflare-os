import {
  Autocomplete, CheckboxList, Field, Fragment, h, Notice, RadioCards, Section,
  type ConfiguratorUIRenderContext, type ConfiguratorUISpec,
} from "@gadgets/configurator-ui";
import type {
  GoogleGroupConfiguratorAlias as Alias,
  GoogleGroupConfiguratorGroupCheck as GroupCheck,
  GoogleGroupConfiguratorPart as Part,
  GoogleGroupConfiguratorRpc as Rpc,
  GoogleGroupConfiguratorValues as Values,
} from "./google-group-configurator-types";

type Context = ConfiguratorUIRenderContext<Rpc, Values>;
type Load<T> = { state: "loading" } | { state: "ready"; value: T } | { state: "failed" };

// Mirrors `validateGroupMemberAddress` in cloud-identity-api.ts.
const GROUP_ADDRESS = /^[a-z0-9._%+'-]{1,64}@[a-z0-9.-]{1,253}$/;
const ACCESS_POLL_MS = 1500;
const ACCESS_WAIT_MS = 3 * 60_000;

/**
 * What the connection includes beyond the group's details and members, each read from the owner's
 * own account with a grant of its own. `grant` must match `GROUP_MAIL_GRANT`, `GROUP_CALENDAR_GRANT`
 * and `GROUP_DRIVE_GRANT` in resources.ts. A new connection includes mail.
 */
const PARTS: Array<{ value: Part; title: string; subtitle: string; grant: string; account: string; needs: string }> = [
  {
    value: "mail", title: "Mail", subtitle: "Mail sent to the group, read from your Gmail inbox",
    grant: "https://groups.google.com/mail", account: "Gmail",
    needs: "Group mail is read from your Gmail inbox, which needs your permission.",
  },
  {
    value: "calendar", title: "Calendar", subtitle: "Events the group is invited to, read from your calendar",
    grant: "https://groups.google.com/calendar", account: "Calendar",
    needs: "The group's events are read from your calendar, which needs your permission.",
  },
  {
    value: "drive", title: "Drive", subtitle: "Files shared with the group, read from your Drive",
    grant: "https://groups.google.com/drive", account: "Drive",
    needs: "Files shared with the group are read from your Drive, which needs your permission.",
  },
];
const DEFAULT_INCLUDE = "mail";

// Module state, as the runtime keeps none for a module.

/** Whether the account lets this app read what each part is read from. */
const access = new Map<Part, Load<boolean>>();
/** Each group's check, by address and who sends to it, so choosing one again doesn't repeat it. */
const checks = new Map<string, Load<GroupCheck | Alias>>();
/** Asking for a part's access: `waiting` while Google's window is open, `error` when asking failed. */
const asking = new Map<Part, { waiting?: true; error?: string }>();
// Each part's count of asks, bumped by every ask for it, so an earlier ask for the same part stops
// waiting while one for another part goes on.
const asks = new Map<Part, number>();

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Starts `request`, keeping its outcome wherever `store` puts it while that is still `current`. */
function track<T>(
  request: Promise<T>, store: (entry: Load<T>) => void, current: () => Load<T> | undefined, rerender: () => void,
): void {
  const entry: Load<T> = { state: "loading" };
  store(entry);
  const settle = (outcome: Load<T>) => {
    if (current() !== entry) return;
    store(outcome);
    rerender();
  };
  request.then(value => settle({ state: "ready", value }), () => settle({ state: "failed" }));
}

function loadAccess({ ui, setValues }: Context, part: Part): void {
  track(ui.canRead(part), entry => { access.set(part, entry); }, () => access.get(part), () => setValues({}));
}

function includes(values: Values, part: Part): boolean {
  return (values.include ?? DEFAULT_INCLUDE).split(",").includes(part);
}

const outside = (values: Values) => includes(values, "mail") && values.senders === "anyone";
const checkKey = (address: string, values: Values) =>
  `${address} ${includes(values, "mail") ? "mail" : ""} ${outside(values) ? "anyone" : ""}`;

function checkOf({ ui, values, setValues }: Context, address: string): Load<GroupCheck | Alias> {
  const key = checkKey(address, values);
  if (!checks.has(key)) {
    const options = { mail: includes(values, "mail"), outsideSenders: outside(values) };
    track(ui.checkGroup(address, options), entry => { checks.set(key, entry); }, () => checks.get(key), () => setValues({}));
  }
  return checks.get(key)!;
}

/**
 * Asks for a part's grant, which the connected account keeps for every connection made with it,
 * so an account that already holds it is never asked. Called from a click, so the browser lets
 * Workshop open Google's consent window; then watches for the grant to land, so nobody has to come
 * back and press anything.
 */
async function allow({ ensureResources, ui, setValues }: Context, part: (typeof PARTS)[number]): Promise<void> {
  const asked = ensureResources([part.grant]);
  const ask = (asks.get(part.value) ?? 0) + 1;
  asks.set(part.value, ask);
  const superseded = () => asks.get(part.value) !== ask;
  asking.set(part.value, { waiting: true });
  setValues({});
  try {
    let held = await asked;
    const deadline = Date.now() + ACCESS_WAIT_MS;
    while (!held) {
      if (Date.now() >= deadline) throw new Error("Access wasn't confirmed. Try again.");
      await sleep(ACCESS_POLL_MS);
      if (superseded()) return;
      held = await ui.canRead(part.value).catch(() => false);
    }
    if (superseded()) return;
    access.set(part.value, { state: "ready", value: true });
    asking.delete(part.value);
  } catch (error) {
    if (superseded()) return;
    asking.set(part.value, { error: error instanceof Error && error.message ? error.message : "Access wasn't allowed." });
  }
  setValues({});
}

/** Until the account lets this app read what `part` is read from. */
function accessNotice(context: Context, part: (typeof PARTS)[number]) {
  const held = access.get(part.value);
  if (held === undefined || held.state === "loading") return null;
  if (held.state === "failed") {
    const retry = () => {
      loadAccess(context, part.value);
      context.setValues({});
    };
    return <Notice tone="error" action={{ label: "Try again", onClick: retry }}>
      Couldn't check this account's {part.account} access.
    </Notice>;
  }
  if (held.value) return null;
  const ask = () => void allow(context, part);
  const state = asking.get(part.value) ?? {};
  if (state.waiting) {
    return <Notice action={{ label: "Open it again", onClick: ask }}>
      Waiting for you to allow access in Google's window.
    </Notice>;
  }
  if (state.error) return <Notice tone="error" action={{ label: "Allow access", onClick: ask }}>{state.error}</Notice>;
  return <Notice action={{ label: "Allow access", onClick: ask }}>{part.needs}</Notice>;
}

/** What the group's recent mail and settings say about connecting it. A group the account isn't in, or one that couldn't be checked, holds Connect back. */
function groupNotices(context: Context, address: string) {
  const check = checkOf(context, address);
  if (check.state === "loading") return null;
  if (check.state === "failed") {
    const retry = () => {
      checks.delete(checkKey(address, context.values));
      context.setValues({});
    };
    return <Notice action={{ label: "Try again", onClick: retry }}>
      Couldn't check this group.
    </Notice>;
  }
  if ("aliasOf" in check.value) {
    const { aliasOf } = check.value;
    // The field keeps what was typed apart from its value, so that goes too.
    const useMain = () => {
      context.clearFields("group");
      context.setValues({ group: aliasOf });
    };
    return <Notice action={{ label: "Use that address", onClick: useMain }}>
      This is another address for {aliasOf}. A group is connected by its main address.
    </Notice>;
  }
  const { mail, membership } = check.value;
  if (membership === "none") {
    return <Notice tone="error">You're not a direct member of this group, so it can't be connected.</Notice>;
  }
  return <Fragment>
    {membership === "manager" && <Notice>
      You manage this group, so this can't tell whether its other members can see the member list.
      Sharing with them only works if the group's "Who can view members" setting includes group
      members.
    </Notice>}
    {membership === "hidden" && <Notice>
      This group hides its member list, so sharing with its members won't work until a group
      manager lets members view it.
    </Notice>}
    {mail === "unverified" && <Notice>
      None of this group's recent mail could be verified, so it won't be shown. This usually means
      DKIM is off for your domain; a Workspace admin can turn it on.
    </Notice>}
    {mail === "empty" && <Notice>
      No mail for this group yet. It will show up as it arrives.
    </Notice>}
  </Fragment>;
}

const validGroup = (values: Values) => GROUP_ADDRESS.test(values.group ?? "") ? values.group! : undefined;

/** Whether the account can read every part the connection includes, each from its own account. */
const canRead = (values: Values) => PARTS.every(part => {
  if (!includes(values, part.value)) return true;
  const held = access.get(part.value);
  return held?.state === "ready" && held.value;
});

export default {
  initial: {},

  isReady({ values }) {
    const group = validGroup(values);
    if (!group || !canRead(values)) return false;
    // Only once the group has been found and the account's own membership answered.
    const check = checks.get(checkKey(group, values));
    return check?.state === "ready" && !("aliasOf" in check.value) && check.value.membership !== "none";
  },

  // Must mirror `parseGroupsUrl` and `groupResourceUrl` in resources.ts, which is what actually
  // mints the capability. This module is transpiled on its own and cannot import them, so
  // `__tests__/configurator-url.test.ts` is what keeps the copies honest.
  initialValuesFromResourceUrl({ resourceUrl }) {
    const url = new URL(resourceUrl);
    const match = /^\/a\/([^/]+)\/g\/([^/]+)\/?$/.exec(url.pathname);
    if (!match) return {};
    const query = url.searchParams;
    const include = PARTS.map(part => part.value)
      .filter(part => part === "mail" ? query.get("mail") !== "off" : query.get(part) === "on");
    return {
      group: `${decodeURIComponent(match[2])}@${decodeURIComponent(match[1])}`.toLowerCase(),
      include: include.join(","),
      ...(query.get("senders") === "anyone" ? { senders: "anyone" } : {}),
    };
  },

  resourceUrl({ values }) {
    const address = validGroup(values);
    if (!address) throw new Error("Choose a group.");
    const at = address.lastIndexOf("@");
    const terms = [
      ...(outside(values) ? ["senders=anyone"] : []),
      ...(includes(values, "mail") ? [] : ["mail=off"]),
      ...(includes(values, "calendar") ? ["calendar=on"] : []),
      ...(includes(values, "drive") ? ["drive=on"] : []),
    ];
    return `https://groups.google.com/a/${encodeURIComponent(address.slice(at + 1))}/g/${encodeURIComponent(address.slice(0, at))}` +
      (terms.length > 0 ? `?${terms.join("&")}` : "");
  },

  render(context) {
    const { values, setValues, ui } = context;
    const included = PARTS.filter(part => includes(values, part.value));
    for (const part of included) if (!access.has(part.value)) loadAccess(context, part.value);
    const group = validGroup(values);
    return <Section>
      <Field
        label="Group"
        description="Choose a group you're in. The connection reads its details and members, and what you include below. Nothing can be sent or changed."
      >
        <Autocomplete
          name="group"
          value={values.group}
          placeholder="Search your groups..."
          loadOptions={query => ui.listGroups(query)}
          onChange={chosen => setValues({ group: chosen })}
        />
      </Field>
      <Field label="Include" description="The group's members see the same, once you share a gadget with them.">
        <CheckboxList
          name="include"
          value={values.include ?? DEFAULT_INCLUDE}
          loadOptions={() => Promise.resolve(PARTS.map(({ value, title, subtitle }) => ({ value, title, subtitle })))}
          onChange={next => setValues({ include: next ?? "" })}
        />
      </Field>
      {includes(values, "mail") && <Field label="Who emails this group?">
        <RadioCards
          value={outside(values) ? "anyone" : "organization"}
          options={[
            {
              value: "organization", title: "Only people at your company",
              description: "Best for internal groups. Stops outsiders from getting email in front of your team just by copying the group's address.",
            },
            {
              value: "anyone", title: "Anyone, including people outside",
              description: "Best for shared addresses like external-feedback@ or support@. Every email to the group shows up right away, including ones from outside your company.",
            },
          ]}
          onChange={next => setValues({ senders: next === "anyone" ? "anyone" : null })}
        />
      </Field>}
      {includes(values, "mail") && accessNotice(context, PARTS[0])}
      {includes(values, "calendar") && accessNotice(context, PARTS[1])}
      {includes(values, "drive") && accessNotice(context, PARTS[2])}
      {group && canRead(values) ? groupNotices(context, group) : null}
    </Section>;
  },
} satisfies ConfiguratorUISpec<Rpc, Values>;
