// Turns the Google Forms API's form and responses into the agent's `GoogleForm` and
// `FormResponse`. Google omits every field at its default (false, 0, an empty list), so each one
// read here is defaulted.

import type {
  RestAnswer, RestChoiceQuestion, RestForm, RestFormResponse, RestItem, RestOption, RestQuestion,
} from "./forms-api";
import type {
  FormAnswer, FormItem, FormOption, FormQuestion, FormResponse, GoogleForm,
} from "./forms-types";

const EMAIL_COLLECTION: Record<string, GoogleForm["emailCollection"]> = {
  VERIFIED: "verified",
  RESPONDER_INPUT: "responderInput",
};

const CHOICE_STYLES: Record<string, "radio" | "checkbox" | "dropdown"> = {
  RADIO: "radio",
  CHECKBOX: "checkbox",
  DROP_DOWN: "dropdown",
};

const RATING_ICONS: Record<string, "star" | "heart" | "thumbUp"> = {
  STAR: "star",
  HEART: "heart",
  THUMB_UP: "thumbUp",
};

const GO_TO_ACTIONS: Record<string, "nextSection" | "restartForm" | "submitForm"> = {
  NEXT_SECTION: "nextSection",
  RESTART_FORM: "restartForm",
  SUBMIT_FORM: "submitForm",
};

/** Only the fields that are set, so an absent optional field stays absent. */
function present<T extends Record<string, unknown>>(fields: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined && value !== "")) as Partial<T>;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** What a question asks for, without its ID, requirement or grading. */
type QuestionKind = DistributiveOmit<FormQuestion, "questionId" | "required" | "grading">;

function option({ value, goToAction, goToSectionId }: RestOption): FormOption {
  let goTo = goToSectionId ? { sectionItemId: goToSectionId }
    : goToAction ? GO_TO_ACTIONS[goToAction] : undefined;
  return { value: value ?? "", ...(goTo ? { goTo } : {}) };
}

function choice(choiceQuestion: RestChoiceQuestion): QuestionKind {
  let options = choiceQuestion.options ?? [];
  return {
    type: "choice",
    style: CHOICE_STYLES[choiceQuestion.type ?? ""] ?? "radio",
    options: options.filter(candidate => !candidate.isOther).map(option),
    allowsOther: options.some(candidate => candidate.isOther === true),
  };
}

function questionKind(question: RestQuestion): QuestionKind {
  if (question.choiceQuestion) return choice(question.choiceQuestion);
  if (question.textQuestion) return { type: "text", paragraph: question.textQuestion.paragraph === true };
  if (question.scaleQuestion) {
    let { low, high, lowLabel, highLabel } = question.scaleQuestion;
    return { type: "scale", low: low ?? 0, high: high ?? 0, ...present({ lowLabel, highLabel }) };
  }
  if (question.ratingQuestion) {
    let { ratingScaleLevel, iconType } = question.ratingQuestion;
    return { type: "rating", levels: ratingScaleLevel ?? 0, icon: RATING_ICONS[iconType ?? ""] ?? "star" };
  }
  if (question.dateQuestion) {
    return {
      type: "date",
      includesYear: question.dateQuestion.includeYear === true,
      includesTime: question.dateQuestion.includeTime === true,
    };
  }
  if (question.timeQuestion) return { type: "time", duration: question.timeQuestion.duration === true };
  if (question.fileUploadQuestion) {
    let { maxFiles } = question.fileUploadQuestion;
    return { type: "fileUpload", ...(maxFiles ? { maxFiles } : {}) };
  }
  return { type: "other" };
}

function questionOf(question: RestQuestion): FormQuestion {
  let grading = question.grading && {
    points: question.grading.pointValue ?? 0,
    correctAnswers: (question.grading.correctAnswers?.answers ?? []).map(answer => answer.value ?? ""),
  };
  return {
    questionId: question.questionId ?? "",
    required: question.required === true,
    ...(grading ? { grading } : {}),
    ...questionKind(question),
  } as FormQuestion;
}

function itemOf(item: RestItem): FormItem {
  let base = { itemId: item.itemId ?? "", ...present({ title: item.title, description: item.description }) };
  if (item.questionItem) {
    return { kind: "question", ...base, question: questionOf(item.questionItem.question ?? {}) };
  }
  if (item.questionGroupItem) {
    let { questions = [], grid } = item.questionGroupItem;
    return {
      kind: "grid",
      ...base,
      style: grid?.columns?.type === "CHECKBOX" ? "checkbox" : "radio",
      columns: (grid?.columns?.options ?? []).map(column => column.value ?? ""),
      rows: questions.map(row => ({
        questionId: row.questionId ?? "",
        title: row.rowQuestion?.title ?? "",
        required: row.required === true,
      })),
    };
  }
  if (item.pageBreakItem) return { kind: "section", ...base };
  if (item.textItem) return { kind: "text", ...base };
  if (item.imageItem) {
    return { kind: "image", ...base, ...present({ altText: item.imageItem.image?.altText }) };
  }
  if (item.videoItem) {
    return {
      kind: "video", ...base,
      youtubeUrl: item.videoItem.video?.youtubeUri ?? "",
      ...present({ caption: item.videoItem.caption }),
    };
  }
  return { kind: "other", ...base };
}

/** The agent's view of a form. */
export function formOf(form: RestForm): GoogleForm {
  let { info = {}, settings = {}, publishSettings } = form;
  let title = info.title ?? "";
  return {
    formId: form.formId ?? "",
    title,
    documentTitle: info.documentTitle || title,
    ...present({ description: info.description }),
    responderUrl: form.responderUri ?? "",
    isQuiz: settings.quizSettings?.isQuiz === true,
    emailCollection: EMAIL_COLLECTION[settings.emailCollectionType ?? ""] ?? "none",
    ...(publishSettings ? {
      publishState: {
        published: publishSettings.publishState?.isPublished === true,
        acceptingResponses: publishSettings.publishState?.isAcceptingResponses === true,
      },
    } : {}),
    ...present({ linkedSpreadsheetId: form.linkedSheetId }),
    items: (form.items ?? []).map(itemOf),
  };
}

/** Each question's ID, in the form's order, with the title its answers are labelled by. */
export type QuestionLabels = ReadonlyMap<string, string>;

/**
 * The label of each question on `form`: an item's title, or for a grid row
 * `"<grid title> [<row title>]"`. Questions come in the form's order, which `responseOf` sorts
 * answers by.
 */
export function questionLabels(form: RestForm): QuestionLabels {
  let labels = new Map<string, string>();
  for (let item of form.items ?? []) {
    let question = item.questionItem?.question;
    if (question?.questionId) labels.set(question.questionId, item.title ?? "");
    for (let row of item.questionGroupItem?.questions ?? []) {
      if (row.questionId) labels.set(row.questionId, `${item.title ?? ""} [${row.rowQuestion?.title ?? ""}]`);
    }
  }
  return labels;
}

function answerOf(questionId: string, answer: RestAnswer, labels: QuestionLabels): FormAnswer {
  let files = answer.fileUploadAnswers?.answers?.map(file => ({
    fileId: file.fileId ?? "", name: file.fileName ?? "", mimeType: file.mimeType ?? "",
  }));
  let { grade } = answer;
  let label = labels.get(questionId);
  return {
    questionId,
    ...(label !== undefined ? { question: label } : {}),
    values: (answer.textAnswers?.answers ?? []).map(value => value.value ?? ""),
    ...(files ? { files } : {}),
    ...(grade ? {
      grade: {
        score: grade.score ?? 0,
        correct: grade.correct === true,
        ...present({ feedback: grade.feedback?.text }),
      },
    } : {}),
  };
}

/**
 * The agent's view of a response, its answers labelled by `labels` and in their order, followed by
 * answers to questions the form no longer has.
 */
export function responseOf(response: RestFormResponse, labels: QuestionLabels): FormResponse {
  let order = [...labels.keys()];
  let rank = (id: string) => {
    let index = order.indexOf(id);
    return index < 0 ? order.length : index;
  };
  let answers = Object.entries(response.answers ?? {})
    .map(([key, answer]) => answerOf(answer.questionId ?? key, answer, labels))
    .toSorted((a, b) => rank(a.questionId) - rank(b.questionId));
  return {
    responseId: response.responseId ?? "",
    createdAt: response.createTime ?? "",
    lastSubmittedAt: response.lastSubmittedTime ?? response.createTime ?? "",
    ...present({ respondentEmail: response.respondentEmail }),
    ...(response.totalScore !== undefined ? { totalScore: response.totalScore } : {}),
    answers,
  };
}
