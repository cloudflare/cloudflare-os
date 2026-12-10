import { ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import { AccessTokenProvider, fetchWithAuthRetry } from "./auth-retry";
import { readGoogleJson } from "./google-response";

/** What Drive calls a Google Form's file. */
export const GOOGLE_FORM_MIME_TYPE = "application/vnd.google-apps.form";

const API_BASE = "https://forms.googleapis.com/v1/forms";
// A form of a few hundred questions is some hundreds of KiB; 10 MiB matches the Docs bound.
const MAX_FORM_BYTES = 10 * 1024 * 1024;
// A page of responses holds at most RESPONSES_PAGE_SIZES[0] of them, each a few KiB unless it
// answers long paragraphs, so a page this large means a form of unusually long answers.
const MAX_RESPONSES_BYTES = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Responses one page asks Google for, fewest last. Google returns at most 5,000 unasked, which a
 * form of long answers could not fit in one cursor page; a page over the byte cap is asked for again
 * in the next size, and Google lets a continuation change its size.
 */
export const RESPONSES_PAGE_SIZES = [100, 20, 4, 1];

/** A choice question's `Option`. */
export type RestOption = {
  value?: string;
  isOther?: boolean;
  goToAction?: string;
  goToSectionId?: string;
};

/** A `ChoiceQuestion`, which is also a grid's columns. */
export type RestChoiceQuestion = { type?: string; options?: RestOption[]; shuffle?: boolean };

/** A `Question`. Google omits a field at its default (false, 0, empty). */
export type RestQuestion = {
  questionId?: string;
  required?: boolean;
  grading?: { pointValue?: number; correctAnswers?: { answers?: { value?: string }[] } };
  choiceQuestion?: RestChoiceQuestion;
  textQuestion?: { paragraph?: boolean };
  scaleQuestion?: { low?: number; high?: number; lowLabel?: string; highLabel?: string };
  dateQuestion?: { includeTime?: boolean; includeYear?: boolean };
  timeQuestion?: { duration?: boolean };
  fileUploadQuestion?: { maxFiles?: number };
  rowQuestion?: { title?: string };
  ratingQuestion?: { ratingScaleLevel?: number; iconType?: string };
};

/** An `Image`. Its `contentUri` is a temporary address for the picture, never returned. */
export type RestImage = { altText?: string };

/** An `Item`: exactly one of its kinds is set. */
export type RestItem = {
  itemId?: string;
  title?: string;
  description?: string;
  questionItem?: { question?: RestQuestion };
  questionGroupItem?: { questions?: RestQuestion[]; grid?: { columns?: RestChoiceQuestion } };
  pageBreakItem?: object;
  textItem?: object;
  imageItem?: { image?: RestImage };
  videoItem?: { video?: { youtubeUri?: string }; caption?: string };
};

/** A `Form`. */
export type RestForm = {
  formId?: string;
  info?: { title?: string; documentTitle?: string; description?: string };
  settings?: { quizSettings?: { isQuiz?: boolean }; emailCollectionType?: string };
  items?: RestItem[];
  responderUri?: string;
  linkedSheetId?: string;
  /** Absent on a form made before Google Forms had publishing settings. */
  publishSettings?: { publishState?: { isPublished?: boolean; isAcceptingResponses?: boolean } };
};

/** An `Answer`. */
export type RestAnswer = {
  questionId?: string;
  grade?: { score?: number; correct?: boolean; feedback?: { text?: string } };
  textAnswers?: { answers?: { value?: string }[] };
  fileUploadAnswers?: { answers?: { fileId?: string; fileName?: string; mimeType?: string }[] };
};

/** A `FormResponse`, its answers keyed by question ID. */
export type RestFormResponse = {
  responseId?: string;
  createTime?: string;
  lastSubmittedTime?: string;
  respondentEmail?: string;
  totalScore?: number;
  answers?: Record<string, RestAnswer>;
};

/** One page of `forms.responses.list`. */
export type RestResponsePage = { responses?: RestFormResponse[]; nextPageToken?: string };

/**
 * The Google Forms API, read-only. Every call goes out with the binding account's token, so what
 * it can read is what Google lets that account read: in practice, forms the account can edit.
 */
export class GoogleFormsApi {
  constructor(private getAccessToken: AccessTokenProvider) {}

  async #get<T>(path: string, params: Record<string, string>, operation: string, maxBytes: number): Promise<T> {
    let url = new URL(`${API_BASE}/${path}`);
    for (let [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    url.searchParams.set("prettyPrint", "false");
    let response = await fetchWithAuthRetry(
      url.toString(), {}, this.getAccessToken, { timeoutMs: REQUEST_TIMEOUT_MS },
    );
    return readGoogleJson<T>(response, { provider: "Google Forms", operation, maxBytes });
  }

  /** The whole form: its info, settings, items and publish state. */
  async getForm(formId: string): Promise<RestForm> {
    let form = await this.#get<RestForm>(encodeURIComponent(formId), {}, "get form", MAX_FORM_BYTES);
    if (form.formId !== formId) throw new Error("Google Forms returned a different form");
    return form;
  }

  /** Only the form's title, which also proves the caller can open it. */
  async getFormTitle(formId: string): Promise<string | undefined> {
    let form = await this.#get<RestForm>(
      encodeURIComponent(formId), { fields: "formId,info(title,documentTitle)" }, "get title",
      MAX_FORM_BYTES);
    if (form.formId !== formId) throw new Error("Google Forms returned a different form");
    return form.info?.title || form.info?.documentTitle;
  }

  /**
   * One page of responses, `submittedAfter` (an RFC 3339 UTC timestamp) keeping only those last
   * submitted after it. A continuation must repeat the first page's filter. A page too large to read
   * is asked for again with fewer responses (see {@link RESPONSES_PAGE_SIZES}), so a run of long
   * answers cannot stop a listing at one place for good.
   */
  async listResponses(
    formId: string, options: { pageToken?: string; submittedAfter?: string } = {},
  ): Promise<RestResponsePage> {
    for (let [attempt, pageSize] of RESPONSES_PAGE_SIZES.entries()) {
      try {
        return await this.#get<RestResponsePage>(`${encodeURIComponent(formId)}/responses`, {
          pageSize: String(pageSize),
          ...(options.pageToken ? { pageToken: options.pageToken } : {}),
          ...(options.submittedAfter ? { filter: `timestamp > ${options.submittedAfter}` } : {}),
        }, "list responses", MAX_RESPONSES_BYTES);
      } catch (error) {
        let tooLarge = error instanceof Error && error.cause instanceof ResponseTooLargeError;
        if (!tooLarge || attempt === RESPONSES_PAGE_SIZES.length - 1) throw error;
      }
    }
    throw new Error("unreachable");
  }

  /**
   * Lists responses without reading any, which proves the caller can read them: Google answers
   * only with whether there are more, which there are not on a form with none.
   */
  async checkResponsesReadable(formId: string): Promise<void> {
    await this.#get<RestResponsePage>(`${encodeURIComponent(formId)}/responses`, {
      pageSize: "1", fields: "nextPageToken",
    }, "check responses", MAX_FORM_BYTES);
  }

  /** One response. */
  getResponse(formId: string, responseId: string): Promise<RestFormResponse> {
    return this.#get<RestFormResponse>(
      `${encodeURIComponent(formId)}/responses/${encodeURIComponent(responseId)}`, {},
      "get response", MAX_RESPONSES_BYTES);
  }
}
