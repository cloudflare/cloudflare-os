/**
 * A pagination cursor.
 *
 * Call `next()` repeatedly on the same RPC object and dispose it when finished. Drain it until
 * `next()` returns `null`; an empty array means only that this call made no visible progress.
 */
export interface Cursor<T> {
  /** The next batch, `[]` when more work remains, or `null` once exhausted. */
  next(): Promise<T[] | null>;
}

/**
 * One Google Form, read-only: its questions and the responses submitted to it. Nothing here
 * changes the form, and nothing submits a response.
 */
export interface GoogleFormSession {
  /** The form's title, description, settings and every item on it, in order. */
  getForm(): Promise<GoogleForm>;

  /**
   * The responses submitted to the form, each with its answers labelled by question. Google does
   * not guarantee their order, so sort by `lastSubmittedAt` when it matters.
   */
  listResponses(options?: FormResponseListOptions): Promise<Cursor<FormResponse>>;

  /** One response, by the `responseId` a listed response carries. Throws if there is none. */
  getResponse(responseId: string): Promise<FormResponse>;
}

/** Narrows `listResponses()`. */
export type FormResponseListOptions = {
  /**
   * Only responses last submitted after this moment (an ISO 8601 timestamp, such as
   * `"2026-12-01T00:00:00Z"`), not at it. Pass the latest `lastSubmittedAt` seen so far to read
   * only newer and edited responses.
   */
  submittedAfter?: string;
};

/** A form as its editors see it. */
export type GoogleForm = {
  formId: string;
  /** The title respondents see. */
  title: string;
  /** The form's file name in Google Drive, which can differ from its title. */
  documentTitle: string;
  description?: string;
  /** Where respondents fill the form in. */
  responderUrl: string;
  /** A quiz's questions can carry points and correct answers, and its responses scores. */
  isQuiz: boolean;
  /**
   * Whether the form collects respondents' email addresses: `"verified"` from their signed-in
   * Google account, `"responderInput"` as typed by them, or `"none"`.
   */
  emailCollection: "none" | "verified" | "responderInput";
  /** Absent for a form made before Google Forms had publishing settings. */
  publishState?: { published: boolean; acceptingResponses: boolean };
  /** The Google Sheet the form copies its responses into, when one is linked. */
  linkedSpreadsheetId?: string;
  items: FormItem[];
};

/** One item on a form, in the order respondents meet them. */
export type FormItem =
  | FormQuestionItem
  | FormGridItem
  | {
    /** A page break: the start of a new section, which an option's `goTo` can jump to. */
    kind: "section";
    itemId: string;
    title?: string;
    description?: string;
  }
  | { kind: "text"; itemId: string; title?: string; description?: string }
  | { kind: "image"; itemId: string; title?: string; description?: string; altText?: string }
  | {
    kind: "video";
    itemId: string;
    title?: string;
    description?: string;
    youtubeUrl: string;
    caption?: string;
  }
  /** A kind of item these types do not describe. */
  | { kind: "other"; itemId: string; title?: string; description?: string };

/** An item asking one question. */
export type FormQuestionItem = {
  kind: "question";
  itemId: string;
  title?: string;
  description?: string;
  question: FormQuestion;
};

/**
 * A grid: one question per row, each answered from the same columns. Each row has its own
 * `questionId`, which is how responses name its answers.
 */
export type FormGridItem = {
  kind: "grid";
  itemId: string;
  title?: string;
  description?: string;
  /** `"checkbox"` lets a respondent choose several columns in a row, `"radio"` only one. */
  style: "radio" | "checkbox";
  columns: string[];
  rows: { questionId: string; title: string; required: boolean }[];
};

/** A question, by what it asks for. */
export type FormQuestion = {
  questionId: string;
  required: boolean;
  /** A quiz question's grading, for a form whose `isQuiz` is true. */
  grading?: {
    points: number;
    /** The answers marked correct. Empty for a question graded by hand. */
    correctAnswers: string[];
  };
} & (
  | {
    type: "choice";
    style: "radio" | "checkbox" | "dropdown";
    options: FormOption[];
    /** Whether respondents can write in their own answer as "Other". */
    allowsOther: boolean;
  }
  | { type: "text"; paragraph: boolean }
  | { type: "scale"; low: number; high: number; lowLabel?: string; highLabel?: string }
  | { type: "rating"; levels: number; icon: "star" | "heart" | "thumbUp" }
  | { type: "date"; includesYear: boolean; includesTime: boolean }
  /** A time of day, or with `duration` an elapsed time. */
  | { type: "time"; duration: boolean }
  | { type: "fileUpload"; maxFiles?: number }
  /** A kind of question these types do not describe. Its answers are still read. */
  | { type: "other" }
);

/** A choice question's option. */
export type FormOption = {
  value: string;
  /**
   * Where a radio or dropdown question sends a respondent who picks this option: on to the next
   * section, back to the start, to the end to submit, or to the section with this `itemId`.
   * Absent when they continue in order.
   */
  goTo?: "nextSection" | "restartForm" | "submitForm" | { sectionItemId: string };
};

/** One submitted response. */
export type FormResponse = {
  responseId: string;
  /** When it was first submitted, as an ISO 8601 timestamp. */
  createdAt: string;
  /** When it was last submitted; later than `createdAt` once a respondent edits it. */
  lastSubmittedAt: string;
  /** Present when the form collects email addresses. */
  respondentEmail?: string;
  /** A quiz response's score, once graded. */
  totalScore?: number;
  /**
   * One entry per question answered, in the form's order, then any answers to questions since
   * deleted. Unanswered questions are absent.
   */
  answers: FormAnswer[];
};

/** A response's answer to one question. */
export type FormAnswer = {
  questionId: string;
  /**
   * The question's title as the form reads now; a grid row's reads `"<grid title> [<row title>]"`.
   * Absent for a question since deleted from the form.
   */
  question?: string;
  /**
   * What the respondent chose or wrote, as Google Forms records it: one value per option ticked,
   * the text written for "Other", and a scale's or rating's number as a string. Empty for a file
   * upload.
   */
  values: string[];
  /** A file-upload question's files, which are stored in the form owner's Google Drive. */
  files?: { fileId: string; name: string; mimeType: string }[];
  /** A quiz answer's grade, once graded. */
  grade?: { score: number; correct: boolean; feedback?: string };
};
