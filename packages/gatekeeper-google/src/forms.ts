import { DurableObject, RpcStub } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import type {
  ActionKind, ApprovalQueue, Gatekeeper, GatekeeperUserVerifier, GitCache, ResourceDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import { AccessTokenCache, type AccessTokenRequest } from "./auth-retry";
import { CursorPager } from "./cursor";
import { fileSubresourceId, requireFileSubresources } from "./file-subresources";
import { GoogleFormsApi, type RestFormResponse } from "./forms-api";
import { formOf, questionLabels, responseOf, type QuestionLabels } from "./forms-model";
import type {
  Cursor, FormResponse, FormResponseListOptions, GoogleForm, GoogleFormSession,
} from "./forms-types";
import { GoogleApiError } from "./google-response";
import { verifyGoogleSubresourceAccess } from "./google-verifier-types";
import { ApprovalQueueRpcTarget, RpcCursor, SharedApprovalQueue } from "./shared-approval-queue";
import FORMS_TYPES_CODE from "./forms-types.txt";

type Env = Cloudflare.Env;

/** What a response ID is made of, checked before it is put in a request's path. */
const RESPONSE_ID = /^[A-Za-z0-9_-]+$/;

/** The agent declarations for a directly bound form. */
export function getGoogleFormsTypesCode(): string {
  return FORMS_TYPES_CODE;
}

export type GoogleFormsGatekeeperImplProps = { userObjectId: string; formId: string };

/** A form's editor URL, which is also its binding's resource URL. */
export function formUrl(formId: string): string {
  return `https://docs.google.com/forms/d/${encodeURIComponent(formId)}/edit`;
}

/**
 * One Google Form, read-only: its questions, settings and responses.
 *
 * Observers — strategy B (one access-controlled unit). Every read reports the form as
 * `forms/form/<formId>`, whether it returns the questions or responses, since Google lets the same
 * people read both: the form's editors. An observer's UserAccount checks it by opening the form
 * and listing its responses with the observer's own token (see `hasNativeFileAccess`). Written to
 * the new-gatekeeper observer contract, so nothing is checked at admission and there is no
 * history to export.
 */
@validateRpc()
export class GoogleFormsGatekeeperImpl
    extends DurableObject<Env, GoogleFormsGatekeeperImplProps>
    implements Gatekeeper<GoogleFormSession> {
  #tokens = new AccessTokenCache(opts => {
    let account = this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId),
    );
    return account.getAccessToken(opts);
  });

  #api = new GoogleFormsApi((opts?: AccessTokenRequest) => this.#tokens.get(opts));

  /**
   * Names the form generically. Its title is the form's own data, which only the observer checks of
   * a read may disclose, and the Workshop shows this description to collaborators no read has been
   * checked for. The form is still opened, so a connection to one its account cannot read fails
   * here rather than on its first read.
   */
  async describe(): Promise<ResourceDescription> {
    let { formId } = this.ctx.props;
    await this.#api.getFormTitle(formId);
    return {
      url: formUrl(formId),
      title: "Google Form",
      snippet: "Google Form (read-only). Call getForm() for its title and questions.",
      suggestedBindingName: "GOOGLE_FORM",
      tsType: "GoogleFormSession",
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return getGoogleFormsTypesCode();
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return [];
  }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>): Promise<GoogleFormSession> {
    let { formId } = this.ctx.props;
    // The queue reports the form on every observation, so no read can leave it out.
    let queue = new SharedApprovalQueue(
      approvalQueue.dup(), [fileSubresourceId({ kind: "form", fileId: formId })]);
    return new GoogleFormSessionImpl(this.#api, formId, queue);
  }

  /** Read-only: nothing is ever submitted. */
  async applyAction(_action: number, _cache: RpcStub<GitCache>): Promise<void> {
    throw new Error("Google Forms is read-only and implements no actions.");
  }
  async rejectAction(_action: number): Promise<void> {
    throw new Error("Google Forms is read-only and implements no actions.");
  }
  async revertAction(_action: number): Promise<void> {
    throw new Error("Google Forms is read-only and implements no actions.");
  }

  /** Every read reports what it depends on, so admission checks nothing. */
  async addObserver(_id: string, _user: Fetcher<GatekeeperUserVerifier>): Promise<void> {}

  async removeObserver(_id: string): Promise<void> {}

  /** No read ever relied on admission, so there is no history to export. */
  async getHistoricalSubresources(): Promise<string[]> {
    return [];
  }

  /**
   * Checks the form subresource every read reports, failing the whole call for any other ID. Each
   * observer's UserAccount answers, reusing recent answers (see UserAccount.checkSubresourceAccess).
   */
  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    requireFileSubresources(subresources, ["form"]);
    return verifyGoogleSubresourceAccess(observers, subresources);
  }
}

/** A form's title and what its answers are labelled by, read once for a cursor or a response. */
type FormLabels = { title: string; labels: QuestionLabels };

@validateRpc()
export class GoogleFormSessionImpl extends ApprovalQueueRpcTarget implements GoogleFormSession {
  #api: GoogleFormsApi;
  #formId: string;
  #queue: SharedApprovalQueue;

  constructor(api: GoogleFormsApi, formId: string, queue: SharedApprovalQueue) {
    super(queue);
    this.#api = api;
    this.#formId = formId;
    this.#queue = queue;
  }

  async #labels(): Promise<FormLabels> {
    let form = await this.#api.getForm(this.#formId);
    return { title: formOf(form).title, labels: questionLabels(form) };
  }

  async getForm(): Promise<GoogleForm> {
    let form = formOf(await this.#api.getForm(this.#formId));
    await this.#queue.authorizeObservation({
      title: "Read Google Form",
      description: `Read the questions and settings of the form "${form.title}".`,
    });
    return form;
  }

  async listResponses(options: FormResponseListOptions = {}): Promise<Cursor<FormResponse>> {
    let submittedAfter = options.submittedAfter === undefined
      ? undefined : rfc3339(options.submittedAfter);
    // The form is read once for the cursor, when its first page needs it, to label every page; a
    // read that fails is tried again by the next page rather than failing every one after it.
    let form: Promise<FormLabels> | undefined;
    let labels = () => form ??= this.#labels().catch((error: unknown) => {
      form = undefined;
      throw error;
    });
    let pager = new CursorPager<RestFormResponse, FormResponse>({
      provider: "Google Forms",
      fetchPage: async pageToken => {
        let page = await this.#api.listResponses(this.#formId, { pageToken, submittedAfter });
        return { items: page.responses ?? [], nextPageToken: page.nextPageToken };
      },
      buildEntries: async responses => {
        let { labels: byQuestion } = await labels();
        return responses.map(response => responseOf(response, byQuestion));
      },
      authorize: async entries => {
        let { title } = await labels();
        await this.#queue.authorizeObservation({
          title: "Read Google Form responses",
          description: `Read ${entries.length} response(s) to the form "${title}"` +
            (submittedAfter ? `, submitted after ${submittedAfter}.` : "."),
        });
      },
    });
    return new RpcCursor(pager, this.#queue);
  }

  async getResponse(responseId: string): Promise<FormResponse> {
    // An ID is checked before it is put in the request's path, where `..` would name another one.
    if (!RESPONSE_ID.test(responseId)) throw noResponse(responseId);
    let [response, { title, labels }] = await Promise.all([
      this.#api.getResponse(this.#formId, responseId).catch((error: unknown) => {
        // A response ID is Google's long random one, so saying there is none discloses nothing.
        if (error instanceof GoogleApiError && error.httpStatus === 404) throw noResponse(responseId);
        throw error;
      }),
      this.#labels(),
    ]);
    if (response.responseId !== responseId) throw new Error("Google Forms returned a different response");
    await this.#queue.authorizeObservation({
      title: "Read a Google Form response",
      description: `Read one response to the form "${title}".`,
    });
    return responseOf(response, labels);
  }
}

function noResponse(responseId: string): Error {
  return new Error(
    `No response with ID "${responseId}" to this form. Call listResponses() for response IDs.`);
}

/**
 * An RFC 3339 timestamp: a date, a time with up to nine fractional digits, as Google writes
 * `lastSubmittedTime`, and `Z` or an offset.
 */
const RFC3339 = /^(\d{4}-\d{2}-\d{2})[Tt](\d{2}:\d{2}:\d{2})(\.\d{1,9})?([Zz]|[+-]\d{2}:\d{2})$/;

/**
 * `timestamp` as the RFC 3339 UTC form the Forms API filters by, or an agent-readable refusal. An
 * RFC 3339 timestamp keeps all its fractional digits: a `lastSubmittedAt` passed back as a cutoff
 * names that response's own moment, which rounding down to milliseconds would put before it, so
 * every poll would return it again.
 */
function rfc3339(timestamp: string): string {
  let parts = RFC3339.exec(timestamp);
  let time = Date.parse(parts ? `${parts[1]}T${parts[2]}${parts[4]!.toUpperCase()}` : timestamp);
  if (Number.isNaN(time)) {
    throw new Error(
      '"submittedAfter" must be an ISO 8601 timestamp, such as "2026-12-01T00:00:00Z".');
  }
  let utc = new Date(time).toISOString();
  return parts ? `${utc.slice(0, 19)}${parts[3] ?? ""}Z` : utc;
}
