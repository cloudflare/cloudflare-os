// The email someone gets when a workspace, or one of its gadgets, is shared with them: what the
// Overseer records of the share (ShareInvite), how it is drawn, and how it is sent. The Overseer
// hands each invite to the recipient's User DO (see PendingUserUpdate.invites), which sends it.

import type { CollaboratorAccess, OutputIcon, WorkpieceId } from "@gadgets/workshop-shared/api";
import { FORMAT_ICON_PNGS, LOGO_PNG } from "./share-email-images.js";
import { accessIncludesGadget, accessIncludesLiveGadget } from "./sharing.js";

/**
 * One share someone is emailed about, as it stood when it was given (see
 * Overseer.addCollaborator()): everything the email shows, so that sending it reads nothing else.
 */
export type ShareInvite = {
  /** Random. The recipient's User DO sends one email per id, however often it is delivered. */
  id: string;
  /** When it was shared (epoch ms), which orders it against the recipient turning emails off. */
  sharedAt: number;
  /** The workspace's Overseer DO id. */
  workspaceId: string;
  workspaceTitle: string;
  /** Who shared it. `id` is their username, usually their email address. */
  sharer: {id: string; name: string};
  /** The whole workspace, with how many it is shared with and holds, or one of its gadgets. */
  shared:
    | {kind: "workspace"; members: number; gadgets: number}
    | {kind: "gadget"; gadgetId: WorkpieceId; title: string; noun: string; icon?: OutputIcon;
       viewOnly: boolean};
};

/** Whether `access` still holds what `invite` tells of. */
export function inviteHeld(access: CollaboratorAccess, {shared}: ShareInvite): boolean {
  if (shared.kind === "workspace") return access.role === "build";
  return shared.viewOnly ? accessIncludesGadget(access, shared.gadgetId)
      : accessIncludesLiveGadget(access, shared.gadgetId);
}

/** Whether `a` and `b` tell of the same share: of one workspace, or of one gadget alike. */
export function sameShare({workspaceId, shared}: ShareInvite, b: ShareInvite): boolean {
  if (workspaceId !== b.workspaceId || shared.kind !== b.shared.kind) return false;
  return shared.kind === "workspace" || (b.shared.kind === "gadget" &&
      shared.gadgetId === b.shared.gadgetId && shared.viewOnly === b.shared.viewOnly);
}

/** What sending share emails needs, all of which a deployment configures (see env.d.ts). */
export type ShareEmailConfig = {
  binding: SendEmail;
  from: string;
  baseUrl: string;
  /** Where every email goes instead of to its recipient, when testing. */
  redirectTo?: string;
};

/** The deployment's share email settings, or undefined when it sends none. */
export function shareEmailConfig(env: Cloudflare.Env): ShareEmailConfig | undefined {
  let {SEND_EMAIL: binding, SHARE_EMAIL_FROM: from, PUBLIC_BASE_URL: baseUrl} = env;
  if (!binding || !from || !baseUrl) return undefined;
  return {binding, from, baseUrl, redirectTo: env.SHARE_EMAIL_REDIRECT_TO || undefined};
}

// Usernames are not always addresses: a password account's may be anything.
const EMAIL_ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Where share emails to `recipient`, a username, go: the redirect when testing, else the username
 * if it is an address; undefined when there is nowhere to send them.
 */
export function shareEmailAddress(config: ShareEmailConfig, recipient: string): string | undefined {
  return config.redirectTo ?? (EMAIL_ADDRESS.test(recipient) ? recipient : undefined);
}

// Rejections that sending the same email again cannot change: the message or the recipient is at
// fault, not the moment. The deployment's own setup is retried, as fixing it may let them through.
const PERMANENT_SEND_ERRORS: Record<string, true> = {E_VALIDATION_ERROR: true,
  E_RECIPIENT_NOT_ALLOWED: true, E_RECIPIENT_PLAN_RESTRICTED: true, E_RECIPIENT_SUPPRESSED: true,
  E_CONTENT_TOO_LARGE: true};

/** Whether `error`, thrown by sendShareEmail(), will be thrown again however often it is retried. */
export function isPermanentShareEmailError(error: unknown): boolean {
  return error instanceof TypeError || (error instanceof Error && "code" in error &&
      Object.hasOwn(PERMANENT_SEND_ERRORS, String(error.code)));
}

// Email Sending refuses longer subjects.
const MAX_SUBJECT_LENGTH = 998;

/** Send `invite` to `recipient`, the username it was shared with, at `address` (shareEmailAddress()). */
export async function sendShareEmail(config: ShareEmailConfig, invite: ShareInvite, recipient: string,
                                     address: string): Promise<void> {
  let {subject, html, text, images} = renderShareEmail(invite, config.baseUrl);
  if (config.redirectTo) subject = `[to ${recipient}] ${subject}`;
  if (subject.length > MAX_SUBJECT_LENGTH) subject = `${subject.slice(0, MAX_SUBJECT_LENGTH - 1)}\u2026`;
  await config.binding.send({
    from: {email: config.from, name: "Cloudflare OS"},
    to: address,
    subject,
    html, text,
    attachments: images.map(({contentId, base64}): EmailAttachment => ({
      disposition: "inline", contentId, filename: `${contentId}.png`, type: "image/png",
      content: Uint8Array.fromBase64(base64),
    })),
  });
}

/** The email for `invite`, linking into the Workshop at `baseUrl`, with the images its HTML embeds. */
export function renderShareEmail(invite: ShareInvite, baseUrl: string): {
  subject: string; html: string; text: string; images: {contentId: string; base64: string}[];
} {
  let {sharer, shared, workspaceTitle} = invite;
  let firstName = sharer.name.trim().split(/\s+/)[0] || sharer.name;
  let base = new URL(baseUrl);
  let root = base.href.endsWith("/") ? base : `${base.href}/`;
  let link = new URL(`workspace/${encodeURIComponent(invite.workspaceId)}`, root);
  // The Settings page in both frontends.
  let settings = new URL("profile", root).href;
  let images = [{contentId: "logo", base64: LOGO_PNG}];
  let content: {subject: string; headline: string; itemTitle: string;
                itemDetail: string; access: string; reason: string; icon: string};
  if (shared.kind === "workspace") {
    content = {
      subject: `${sharer.name} added you to the ${workspaceTitle} workspace`,
      headline: `${firstName} added you to the ${workspaceTitle} workspace`,
      itemTitle: workspaceTitle,
      itemDetail: `${shared.members} member${shared.members === 1 ? "" : "s"} \u00b7 ` +
          `${shared.gadgets} gadget${shared.gadgets === 1 ? "" : "s"}`,
      access: "Member",
      reason: `${sharer.name} added you to ${workspaceTitle}`,
      icon: folderIcon(monogram(workspaceTitle, /\s+/)),
    };
  } else {
    link.searchParams.set("w", String(shared.gadgetId));
    // A blueprint may name a glyph newer than this build, which draws the generic app's.
    let icon = shared.icon && Object.hasOwn(FORMAT_ICON_PNGS, shared.icon) ? shared.icon : "appWindow";
    images.push({contentId: "format", base64: FORMAT_ICON_PNGS[icon]});
    content = {
      subject: `${sharer.name} shared ${shared.title} with you`,
      headline: `${firstName} shared ${shared.title} with you`,
      itemTitle: shared.title,
      itemDetail: `${shared.noun} \u00b7 ${workspaceTitle}`,
      access: shared.viewOnly ? "Can view" : "Can use",
      reason: `${sharer.name} shared ${shared.title} with you`,
      icon: FORMAT_ICON,
    };
  }
  let open = `Open ${content.itemTitle}`;
  let footer = `You got this because ${content.reason}.`;
  let text = [
    `${sharer.name} (${sharer.id})`, "",
    content.headline, "",
    `${content.itemTitle} \u00b7 ${content.itemDetail} \u00b7 ${content.access}`, "",
    `${open}: ${link.href}`, "",
    footer, `To stop these emails, turn them off in Settings: ${settings}`,
    `Cloudflare OS \u00b7 ${base.host}`,
  ].join("\n");
  // The subject is a header: no line breaks.
  return {subject: content.subject.replace(/[\r\n]+/g, " "), text, images, html: page({
    ...content, sharer, open, footer, href: link.href, settings, host: base.host,
  })};
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
}

// Two letters for an icon: the first of each of the first two words, or the first two of one, as
// the experimental UI labels a workspace's icon (workspaces/workspaceLabel.ts).
function monogram(text: string, separator: RegExp): string {
  let words = text.trim().split(separator).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? "?").slice(0, 2)).toUpperCase();
}

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

// The experimental UI's default workspace icon, a black folder with its label on the lighter
// front, drawn in tables since mail clients don't draw SVG.
function folderIcon(label: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:separate">` +
    `<tr><td style="width:17px;height:4px;background:#000000;border-radius:5px 5px 0 0;font-size:0;line-height:0">&nbsp;</td>` +
    `<td style="width:27px;font-size:0;line-height:0">&nbsp;</td></tr>` +
    `<tr><td colspan="2" style="width:44px;height:36px;background:#000000;border-radius:0 10px 10px 10px;padding:0">` +
    `<table role="presentation" cellpadding="0" cellspacing="0" width="44" style="border-collapse:separate">` +
    `<tr><td style="height:6px;font-size:0;line-height:0">&nbsp;</td></tr>` +
    `<tr><td align="center" style="height:30px;background:#292929;border-radius:10px;color:#ffffff;` +
    `font:600 13px ${FONT};letter-spacing:0.02em">${escapeHtml(label)}</td></tr></table></td></tr></table>`;
}

// An output format's glyph (the "format" image) on a grey tile.
const FORMAT_ICON =
    `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:separate">` +
    `<tr><td align="center" style="width:48px;height:48px;background:#ebebeb;border-radius:12px">` +
    `<img src="cid:format" width="24" height="24" alt="" style="display:block;border:0"></td></tr></table>`;

function page(c: {
  sharer: ShareInvite["sharer"]; headline: string; itemTitle: string;
  itemDetail: string; access: string; icon: string; open: string; href: string; footer: string;
  settings: string; host: string;
}): string {
  let e = escapeHtml;
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light"><title>${e(c.headline)}</title></head>
<body style="margin:0;padding:0;background:#fafafa">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa">
<tr><td align="center" style="padding:40px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;font-family:${FONT}">
<tr><td style="padding:0 4px 20px">
<table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td style="padding-right:10px;vertical-align:middle"><img src="cid:logo" width="32" height="32" alt="" style="display:block;border:0"></td>
<td style="vertical-align:middle;font-size:20px;font-weight:600;color:#111111">Cloudflare OS</td>
</tr></table></td></tr>
<tr><td style="background:#ffffff;border:1px solid #ebebeb;border-radius:28px;padding:32px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
<tr><td>
<table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td style="width:44px;height:44px;border-radius:22px;background:#f2f2f2;text-align:center;vertical-align:middle;font-size:15px;font-weight:500;color:#222222">${e(monogram(c.sharer.name, /[\s@._-]+/))}</td>
<td style="padding-left:14px;vertical-align:middle">
<div style="font-size:16px;font-weight:500;color:#111111;line-height:22px">${e(c.sharer.name)}</div>
<div style="font-size:15px;color:#737373;line-height:21px">${e(c.sharer.id)}</div>
</td></tr></table></td></tr>
<tr><td style="padding-top:24px;font-size:24px;line-height:30px;font-weight:700;letter-spacing:-0.02em;color:#111111">${e(c.headline)}</td></tr>
<tr><td style="padding-top:24px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;border-radius:22px">
<tr><td style="padding:16px 20px;width:48px;vertical-align:middle">${c.icon}</td>
<td style="padding:16px 8px;vertical-align:middle">
<div style="font-size:16px;font-weight:500;color:#111111;line-height:22px">${e(c.itemTitle)}</div>
<div style="font-size:14px;color:#737373;line-height:20px">${e(c.itemDetail)}</div>
</td>
<td align="right" style="padding:16px 20px;vertical-align:middle;font-size:15px;color:#737373;white-space:nowrap">${e(c.access)}</td>
</tr></table></td></tr>
<tr><td style="padding-top:24px">
<a href="${e(c.href)}" style="display:inline-block;background:#0a0a0a;color:#ffffff;text-decoration:none;font-size:16px;font-weight:600;line-height:20px;padding:14px 24px;border-radius:999px">${e(c.open)}</a>
</td></tr>
</table></td></tr>
<tr><td style="padding:20px 8px 0;font-size:13px;line-height:20px;color:#a3a3a3">${e(c.footer)}<br>
To stop these emails, turn them off in <a href="${e(c.settings)}" style="color:#737373;text-decoration:underline">Settings</a>.<br>
Cloudflare OS &middot; ${e(c.host)}</td></tr>
</table></td></tr></table>
</body></html>`;
}
