// The deployment's one Google Chat app ("Cloudflare OS"): its own service-account credentials, and
// the endpoint, `POST {BASE_URL}/chat/events`, where Google sends it the conversation events of a
// Google Workspace add-on, and the clicks on its cards' buttons. Each event goes to the
// `ChatHookDriver` of its space. Nothing here happens unless the deployment sets both the app's
// key and its Cloud project number.

import { SignJWT, importPKCS8, jwtVerify } from "jose";
import type { AccessTokenProvider } from "./auth-retry";
import type { ChatMessageRaw, ChatSpaceRaw, ChatUserRaw } from "./chat-api";
import { getBaseUrl, type GoogleOAuthEnv } from "./oauth";
import { obsContext } from "./observability";
import { GOOGLE_JWKS } from "./pubsub-push";

const logger = obsContext.createLogger({ component: "gatekeeper.google.chat-app", vendorId: "google" });

/** Deployment settings for the Chat app; with either missing, the app is off. */
export type ChatAppEnv = {
  /** The JSON key of the service account the app acts as (a secret). */
  CHAT_APP_SERVICE_ACCOUNT_JSON?: string;
  /** The number of the Cloud project the Chat app is configured in, which names the account Google sends its events as. */
  CHAT_APP_PROJECT_NUMBER?: string;
  /**
   * Where people open Cloudflare OS, which the app's "Connect a gadget" button links to; optional
   * behind the shared router, whose origin it defaults to (see workshopUrlFor()).
   */
  WORKSHOP_URL?: string;
  /**
   * The display name the deployment's Google Chat app is configured with in Google Cloud, which
   * people `@mention` it by; "Cloudflare OS" when unset or blank (see chatAppName()).
   */
  CHAT_APP_NAME?: string;
};

/** Whether this deployment has configured the Chat app, without which its endpoint answers 404. */
export function chatAppConfigured(env: ChatAppEnv): boolean {
  return !!env.CHAT_APP_SERVICE_ACCOUNT_JSON && !!env.CHAT_APP_PROJECT_NUMBER;
}

/** The display name of the deployment's Chat app. */
export function chatAppName(env: ChatAppEnv): string {
  return env.CHAT_APP_NAME?.trim() || "Cloudflare OS";
}

const TOKEN_URL = "https://oauth2.googleapis.com/token";
/** A token is minted afresh once it is this close to expiring. */
const TOKEN_EXPIRY_SAFETY_MS = 60_000;
/** How long one token exchange may take, whether or not its caller sets a deadline of its own. */
export const TOKEN_EXCHANGE_TIMEOUT_MS = 15_000;

/** The app's last token, shared by everything in this isolate that acts as the app. */
let cached: { email: string; token: string; expiresAt: number } | undefined;

/**
 * Access tokens for acting as the Chat app, minted from its service-account key. `signal` aborts
 * this provider's own token exchanges; only finished ones are shared, so no other caller's.
 */
export function chatAppTokens(env: ChatAppEnv, signal?: AbortSignal): AccessTokenProvider {
  let key: { client_email: string; private_key: string } | undefined;
  return async opts => {
    key ??= parseServiceAccountKey(env.CHAT_APP_SERVICE_ACCOUNT_JSON);
    if (cached && cached.email === key.client_email && Date.now() < cached.expiresAt - TOKEN_EXPIRY_SAFETY_MS &&
        !opts?.forceRefresh && opts?.staleToken !== cached.token) {
      return cached.token;
    }
    const minted = await mintAppToken(key, signal);
    cached = minted;
    return minted.token;
  };
}

function parseServiceAccountKey(json: string | undefined): { client_email: string; private_key: string } {
  let key: { client_email?: unknown; private_key?: unknown } | undefined;
  try {
    key = JSON.parse(json ?? "");
  } catch {
    // Reported below.
  }
  if (typeof key?.client_email !== "string" || typeof key.private_key !== "string") {
    throw new Error("CHAT_APP_SERVICE_ACCOUNT_JSON is not a service-account key.");
  }
  return { client_email: key.client_email, private_key: key.private_key };
}

/**
 * Exchange a self-signed assertion for a token (OAuth 2.0 JWT bearer grant), until
 * TOKEN_EXCHANGE_TIMEOUT_MS pass or `callerSignal` aborts.
 */
async function mintAppToken(key: { client_email: string; private_key: string }, callerSignal?: AbortSignal) {
  callerSignal?.throwIfAborted();
  const timeout = AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  const assertion = await new SignJWT({ scope: "https://www.googleapis.com/auth/chat.bot" })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(key.client_email)
    .setAudience(TOKEN_URL)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(await importPKCS8(key.private_key, "RS256"));
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    signal,
  });
  let body: { access_token?: string; expires_in?: number } | undefined;
  if (response.ok) {
    try {
      body = await response.json<{ access_token?: string; expires_in?: number }>();
    } catch {
      // Cut off while reading, rather than sent something else.
      signal.throwIfAborted();
    }
  }
  if (!body?.access_token || typeof body.expires_in !== "number") {
    throw new Error("Google refused the Chat app's service account.");
  }
  return { email: key.client_email, token: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
}

/**
 * How long one event's work may take before it gives up, so that Google, which waits 30 seconds for
 * the app to answer, is answered in time.
 */
export const INTERACTION_DEADLINE_MS = 20_000;

/** What is left until `deadline`, an absolute time, as a delay withDeadline() accepts: at least 1 ms. */
export const remaining = (deadline: number) => Math.max(1, deadline - Date.now());

/** Run `run` with a signal that aborts with a `TimeoutError` after `ms`. */
export async function withDeadline<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("The deadline passed.", "TimeoutError")), ms);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** The part of a Google Workspace add-on event for Chat that the app acts on. */
type ChatAppEvent = {
  /**
   * For a click, the parameters of the button's action (see gadgetPickerCard()), which say what
   * it does: an HTTP add-on's actions all call this one endpoint.
   */
  commonEventObject?: { parameters?: Record<string, string> };
  chat?: {
    user?: ChatUserRaw;
    /** When the event happened. */
    eventTime?: string;
    messagePayload?: { space?: ChatSpaceRaw; message?: ChatMessageRaw };
    /** `interactionAdd` when it was added by a mention, which Google also sends as a message event. */
    addedToSpacePayload?: { space?: ChatSpaceRaw; interactionAdd?: boolean };
    removedFromSpacePayload?: { space?: ChatSpaceRaw };
    buttonClickedPayload?: { space?: ChatSpaceRaw; isDialogEvent?: boolean };
  };
};

/**
 * Handle one event Google sends the Chat app: a message to it, its being added to or removed
 * from a conversation, or a click on one of its cards' buttons, goes to that conversation's
 * driver; everything else is acknowledged and ignored. A 5xx makes Chat send the event again.
 */
export async function handleChatAppEvent(request: Request, env: Cloudflare.Env & GoogleOAuthEnv & ChatAppEnv,
                                         exports: Cloudflare.Exports): Promise<Response> {
  if (!chatAppConfigured(env)) return new Response("Not Found", { status: 404 });
  try {
    const token = /^Bearer (\S+)$/.exec(request.headers.get("Authorization") ?? "")?.[1] ?? "";
    const { payload } = await jwtVerify(token, GOOGLE_JWKS, {
      issuer: ["https://accounts.google.com", "accounts.google.com"],
      audience: `${getBaseUrl(env)}/chat/events`,
      requiredClaims: ["iat", "exp"],
    });
    if (payload.email !== `service-${env.CHAT_APP_PROJECT_NUMBER}@gcp-sa-gsuiteaddons.iam.gserviceaccount.com` ||
        payload.email_verified !== true) {
      throw new Error("Unexpected Chat app event identity");
    }
  } catch {
    return new Response("Unauthorized", { status: 401 });
  }

  let event: ChatAppEvent | null;
  try {
    event = await request.json<ChatAppEvent | null>();
  } catch {
    // Acknowledged: sending it again would only repeat it.
    return Response.json({});
  }
  const chat = event?.chat;
  const { messagePayload, addedToSpacePayload, removedFromSpacePayload, buttonClickedPayload } = chat ?? {};
  try {
    if (messagePayload?.space?.name && messagePayload.message?.name) {
      const { space, message } = messagePayload;
      await exports.ChatHookDriver.getByName(messagePayload.space.name)
        .ingestAppMessage({ space, message, user: chat?.user });
    } else if (addedToSpacePayload?.space?.name) {
      await exports.ChatHookDriver.getByName(addedToSpacePayload.space.name)
        .appAdded(addedToSpacePayload.space, chat?.eventTime, chat?.user, addedToSpacePayload.interactionAdd);
    } else if (removedFromSpacePayload?.space?.name) {
      await exports.ChatHookDriver.getByName(removedFromSpacePayload.space.name).appRemoved(chat?.eventTime);
    } else if (buttonClickedPayload?.space?.name && !buttonClickedPayload.isDialogEvent) {
      const update = await exports.ChatHookDriver.getByName(buttonClickedPayload.space.name).handleButtonClick({
        space: buttonClickedPayload.space, user: chat?.user, parameters: event?.commonEventObject?.parameters,
        eventTime: chat?.eventTime,
      });
      // Replaces the clicked message's cards.
      if (update) {
        return Response.json({ hostAppDataAction: { chatDataAction: { updateMessageAction: { message: update } } } });
      }
    }
  } catch (error) {
    logger.error("failed to handle a Chat app event", { event: "chat.app.event.failed", error });
    return new Response("Internal Server Error", { status: 500 });
  }
  return Response.json({});
}
