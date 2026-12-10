import {
  Autocomplete, Field, h, Notice, Section, type ConfiguratorUIRenderContext, type ConfiguratorUISpec,
} from "@gadgets/configurator-ui";
import type {
  GmailMessageConfiguratorAudience as Audience,
  GmailMessageConfiguratorRpc as Rpc,
  GmailMessageConfiguratorValues as Values,
} from "./gmail-message-configurator-types";

type Context = ConfiguratorUIRenderContext<Rpc, Values>;
type Load<T> = { state: "loading" } | { state: "ready"; value: T } | { state: "failed" };

/** Must match `GROUP_MAIL_GRANT` in resources.ts: read-only Gmail, which the email is read with. */
const GMAIL_GRANT = "https://groups.google.com/mail";
// Mirrors `GMAIL_MESSAGE_ID_RE` in resources.ts.
const MESSAGE_ID = /^[0-9a-f]{1,32}$/;
const ACCESS_POLL_MS = 1500;
const ACCESS_WAIT_MS = 3 * 60_000;

// Module state, as the runtime keeps none for a module.

/** Whether the account lets this app read its mail. */
let mailAccess: Load<boolean> | undefined;
/** Who each checked email would be readable by, by message ID. */
const audiences = new Map<string, Load<Audience>>();
/** Asking for Gmail access: `waiting` while Google's window is open, `error` when asking failed. */
let asking: { waiting?: true; error?: string } = {};
let asks = 0;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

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

function loadMailAccess({ ui, setValues }: Context): void {
  track(ui.canReadMail(), entry => { mailAccess = entry; }, () => mailAccess, () => setValues({}));
}

/** Asks for the Gmail grant from a click, then watches for it to land. */
async function allowMail({ ensureResources, ui, setValues }: Context): Promise<void> {
  const asked = ensureResources([GMAIL_GRANT]);
  const ask = ++asks;
  asking = { waiting: true };
  setValues({});
  try {
    // A host can answer as soon as Google's window opens, before anything is granted, so the grant
    // itself is what's waited for.
    await asked;
    const deadline = Date.now() + ACCESS_WAIT_MS;
    while (!await ui.canReadMail().catch(() => false)) {
      if (ask !== asks) return;
      if (Date.now() >= deadline) throw new Error("Access wasn't confirmed. Try again.");
      await sleep(ACCESS_POLL_MS);
    }
    if (ask !== asks) return;
    mailAccess = { state: "ready", value: true };
    asking = {};
  } catch (error) {
    if (ask !== asks) return;
    asking = { error: error instanceof Error && error.message ? error.message : "Access wasn't allowed." };
  }
  setValues({});
}

function mailNotice(context: Context) {
  if (mailAccess === undefined || mailAccess.state === "loading") return null;
  if (mailAccess.state === "failed") {
    const retry = () => {
      loadMailAccess(context);
      context.setValues({});
    };
    return <Notice tone="error" action={{ label: "Try again", onClick: retry }}>
      Couldn't check this account's Gmail access.
    </Notice>;
  }
  if (mailAccess.value) return null;
  const allow = () => void allowMail(context);
  if (asking.waiting) {
    return <Notice action={{ label: "Open it again", onClick: allow }}>
      Waiting for you to allow access in Google's window.
    </Notice>;
  }
  if (asking.error) return <Notice tone="error" action={{ label: "Allow access", onClick: allow }}>{asking.error}</Notice>;
  return <Notice action={{ label: "Allow access", onClick: allow }}>
    The email is read from your Gmail inbox, which needs your permission.
  </Notice>;
}

function audienceOf({ ui, setValues }: Context, messageId: string): Load<Audience> {
  if (!audiences.has(messageId)) {
    track(ui.checkMessage(messageId), entry => { audiences.set(messageId, entry); },
      () => audiences.get(messageId), () => setValues({}));
  }
  return audiences.get(messageId)!;
}

/** Who the chosen email will be readable by, once a gadget using it is shared. */
function audienceNotice(context: Context, messageId: string) {
  const audience = audienceOf(context, messageId);
  if (audience.state === "loading") return null;
  if (audience.state === "failed") {
    const retry = () => {
      audiences.delete(messageId);
      context.setValues({});
    };
    return <Notice tone="error" action={{ label: "Try again", onClick: retry }}>Couldn't check this email.</Notice>;
  }
  if ("refusal" in audience.value) return <Notice tone="error">{audience.value.refusal}</Notice>;
  const readers = audience.value.groups.map(group => `the members of ${group.address}`);
  return <Notice>
    {readers.length > 0
      ? `Once you share a gadget using it, ${readers.join(" and ")} can read this email, and nothing else of your mailbox.`
      : "Only you can read this email: it isn't the mail of a Google Group."}
  </Notice>;
}

const chosen = (values: Values) => MESSAGE_ID.test(values.message ?? "") ? values.message! : undefined;

/** The groups the chosen email was checked to be for, which connecting it approves. */
function checkedGroups(message: string): { id: string; address: string }[] | undefined {
  const audience = audiences.get(message);
  return audience?.state === "ready" && "groups" in audience.value ? audience.value.groups : undefined;
}

export default {
  initial: {},

  isReady({ values }) {
    const message = chosen(values);
    return message !== undefined && mailAccess?.state === "ready" && mailAccess.value &&
      checkedGroups(message) !== undefined;
  },

  // Must mirror `parseGmailMessageUrl` and `gmailMessageResourceUrl` in resources.ts, which is what
  // actually mints the capability. `__tests__/configurator-url.test.ts` keeps the copies honest.
  // The groups a URL names are worked out again, so the owner approves the ones shown.
  initialValuesFromResourceUrl({ resourceUrl }) {
    const match = /^https:\/\/mail\.google\.com\/mail\/#all\/([0-9a-f]{1,32})(?:\?groups=[^#]*)?$/.exec(resourceUrl);
    return match ? { message: match[1] } : {};
  },

  resourceUrl({ values }) {
    const message = chosen(values);
    const groups = message && checkedGroups(message);
    if (!message || !groups) throw new Error("Choose an email.");
    const ids = [...new Set(groups.map(group => group.id))].toSorted();
    return `https://mail.google.com/mail/#all/${message}` + (ids.length > 0 ? `?groups=${ids.join(",")}` : "");
  },

  render(context) {
    const { values, setValues, ui } = context;
    if (mailAccess === undefined) loadMailAccess(context);
    const message = chosen(values);
    const canRead = mailAccess?.state === "ready" && mailAccess.value;
    return <Section>
      {mailNotice(context)}
      {canRead && <Field
        label="Email"
        description="Choose one email you received or sent. The connection reads only that email; nothing can be sent or changed."
      >
        <Autocomplete
          name="message"
          value={values.message}
          placeholder="Search your mail, as in Gmail's search box..."
          loadOptions={query => ui.findMessages(query)}
          onChange={picked => setValues({ message: picked })}
        />
      </Field>}
      {canRead && message ? audienceNotice(context, message) : null}
    </Section>;
  },
} satisfies ConfiguratorUISpec<Rpc, Values>;
