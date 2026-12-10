// The Google account a Gmail or Google Group binding belongs to.
//
// The account is pinned by its stable subject the first time the binding reads it, so a reconnect
// to a different Google account is refused rather than read from. Both binding classes keep it
// under the same keys, which is what lets either class serve a Google Group binding created by
// the other.

import { type AccessTokenProvider, type AccessTokenRequest } from "./auth-retry";
import { getGoogleAccountProfile, getGoogleAccountSubject } from "./google-api";

const SUBJECT_KEY = "gmail:accountSubject";
const EMAIL_KEY = "selfEmail";

const ANOTHER_ACCOUNT =
  "This Gmail binding belongs to a different Google account. Reconnect the original account.";

/** The binding's pinned Google account, and access tokens checked against it. */
export class AccountPin {
  #kv: DurableObjectStorage["kv"];
  #tokens: AccessTokenProvider;
  #verifiedToken?: string;
  #subjectToken?: string;
  #tokenSubject?: string;

  constructor(storage: DurableObjectStorage, tokens: AccessTokenProvider) {
    this.#kv = storage.kv;
    this.#tokens = tokens;
  }

  async #getTokenSubject(token: string): Promise<string> {
    if (token !== this.#subjectToken) {
      this.#tokenSubject = await getGoogleAccountSubject(token);
      this.#subjectToken = token;
    }
    return this.#tokenSubject!;
  }

  /** An access token for the connected account, refused once it is no longer the pinned one. */
  async getAccessToken(opts?: AccessTokenRequest): Promise<string> {
    const token = await this.#tokens(opts);
    if (token !== this.#verifiedToken) {
      const pinned = this.#kv.get<string>(SUBJECT_KEY);
      if (pinned && pinned !== await this.#getTokenSubject(token)) throw new Error(ANOTHER_ACCOUNT);
      this.#verifiedToken = token;
    }
    return token;
  }

  /**
   * The mailbox's address and its owner's Google account subject, which the binding pins. Both
   * come from one read of the account's profile, with the token that answered it; a token Google
   * refuses before it expires is replaced once, the replacement checked against the pin too.
   */
  async getAccount(): Promise<{email: string; subject: string}> {
    const cached = this.#kv.get<string>(EMAIL_KEY);
    let token = await this.getAccessToken();
    const profile = await getGoogleAccountProfile(async retry => {
      if (retry) token = await this.getAccessToken(retry);
      return token;
    });
    const subject = profile.sub;
    this.#subjectToken = token;
    this.#tokenSubject = subject;
    if (!profile.email) throw new Error("Google account has no email address.");
    const pinned = this.#kv.get<string>(SUBJECT_KEY);
    if (pinned && pinned !== subject) throw new Error(ANOTHER_ACCOUNT);
    // Legacy bindings predate subject pinning. Verify their last known email once before adopting
    // a stable subject; after that, Workspace primary-email renames are safe to accept.
    if (!pinned && cached && cached.toLowerCase() !== profile.email.toLowerCase()) {
      throw new Error(ANOTHER_ACCOUNT);
    }
    if (!pinned) this.#kv.put(SUBJECT_KEY, subject);
    this.#kv.put(EMAIL_KEY, profile.email);
    return {email: profile.email, subject};
  }

  /** The mailbox's address as {@link getAccount} last verified it, with no Google request. */
  get lastEmail(): string | undefined {
    return this.#kv.get<string>(EMAIL_KEY);
  }

  /** The Google account subject the binding is pinned to, once it has read anything. */
  get pinnedSubject(): string | undefined {
    return this.#kv.get<string>(SUBJECT_KEY);
  }
}
