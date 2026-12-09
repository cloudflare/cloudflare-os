import { describe, expect, it } from "vitest";
import type { RestForm, RestFormResponse } from "../src/forms-api";
import { formOf, questionLabels, responseOf } from "../src/forms-model";

/**
 * A form as the Forms API returns it, which omits every field at its default: `required` and
 * `isQuiz` when false, a scale's `low` when 0, `publishSettings` on a form older than publishing.
 */
const FORM: RestForm = {
  formId: "form-1",
  info: { title: "Team offsite", documentTitle: "Offsite survey (2026)", description: "Tell us what you think." },
  settings: { quizSettings: { isQuiz: true }, emailCollectionType: "VERIFIED" },
  responderUri: "https://docs.google.com/forms/d/e/1FAIpQL-x/viewform",
  linkedSheetId: "sheet-1",
  publishSettings: { publishState: { isPublished: true } },
  items: [
    {
      itemId: "i1", title: "Which city?",
      questionItem: {
        question: {
          questionId: "q1", required: true,
          grading: { pointValue: 2, correctAnswers: { answers: [{ value: "Lisbon" }] } },
          choiceQuestion: {
            type: "RADIO",
            options: [
              { value: "Lisbon", goToAction: "SUBMIT_FORM" },
              { value: "Austin", goToSectionId: "s1" },
              { isOther: true },
            ],
          },
        },
      },
    },
    { itemId: "s1", title: "Travel", description: "About getting there", pageBreakItem: {} },
    {
      itemId: "i2", title: "How was it?",
      questionItem: { question: { questionId: "q2", scaleQuestion: { high: 5, highLabel: "Great" } } },
    },
    {
      itemId: "i3", title: "Rate the sessions",
      questionGroupItem: {
        grid: { columns: { type: "CHECKBOX", options: [{ value: "Good" }, { value: "Bad" }] } },
        questions: [
          { questionId: "q3a", required: true, rowQuestion: { title: "Morning" } },
          { questionId: "q3b", rowQuestion: { title: "Afternoon" } },
        ],
      },
    },
    { itemId: "i4", title: "Anything else?", questionItem: { question: { questionId: "q4", textQuestion: { paragraph: true } } } },
    { itemId: "i5", title: "Photos", questionItem: { question: { questionId: "q5", fileUploadQuestion: { maxFiles: 3 } } } },
    { itemId: "i6", questionItem: { question: { questionId: "q6", dateQuestion: { includeYear: true } } } },
    { itemId: "i7", title: "Map", imageItem: { image: { altText: "Venue map" } } },
    { itemId: "i8", title: "Welcome", videoItem: { video: { youtubeUri: "https://www.youtube.com/watch?v=abc" } } },
    { itemId: "i9", title: "Thanks", textItem: {} },
    { itemId: "i10", title: "Stars", questionItem: { question: { questionId: "q10", ratingQuestion: { ratingScaleLevel: 5, iconType: "HEART" } } } },
    { itemId: "i11", title: "Newer", questionItem: { question: { questionId: "q11" } } },
    { itemId: "i12", title: "Mystery" },
  ],
};

describe("formOf", () => {
  it("reads a form's info, settings and publish state, defaulting what Google omits", () => {
    let { items, ...form } = formOf(FORM);
    expect(form).toEqual({
      formId: "form-1",
      title: "Team offsite",
      documentTitle: "Offsite survey (2026)",
      description: "Tell us what you think.",
      responderUrl: "https://docs.google.com/forms/d/e/1FAIpQL-x/viewform",
      isQuiz: true,
      emailCollection: "verified",
      publishState: { published: true, acceptingResponses: false },
      linkedSpreadsheetId: "sheet-1",
    });
    expect(items).toHaveLength(FORM.items!.length);
  });

  it("reads every kind of item and question", () => {
    expect(formOf(FORM).items).toEqual([
      {
        kind: "question", itemId: "i1", title: "Which city?",
        question: {
          questionId: "q1", required: true, grading: { points: 2, correctAnswers: ["Lisbon"] },
          type: "choice", style: "radio", allowsOther: true,
          options: [
            { value: "Lisbon", goTo: "submitForm" },
            { value: "Austin", goTo: { sectionItemId: "s1" } },
          ],
        },
      },
      { kind: "section", itemId: "s1", title: "Travel", description: "About getting there" },
      {
        kind: "question", itemId: "i2", title: "How was it?",
        question: { questionId: "q2", required: false, type: "scale", low: 0, high: 5, highLabel: "Great" },
      },
      {
        kind: "grid", itemId: "i3", title: "Rate the sessions", style: "checkbox", columns: ["Good", "Bad"],
        rows: [
          { questionId: "q3a", title: "Morning", required: true },
          { questionId: "q3b", title: "Afternoon", required: false },
        ],
      },
      {
        kind: "question", itemId: "i4", title: "Anything else?",
        question: { questionId: "q4", required: false, type: "text", paragraph: true },
      },
      {
        kind: "question", itemId: "i5", title: "Photos",
        question: { questionId: "q5", required: false, type: "fileUpload", maxFiles: 3 },
      },
      {
        kind: "question", itemId: "i6",
        question: { questionId: "q6", required: false, type: "date", includesYear: true, includesTime: false },
      },
      { kind: "image", itemId: "i7", title: "Map", altText: "Venue map" },
      { kind: "video", itemId: "i8", title: "Welcome", youtubeUrl: "https://www.youtube.com/watch?v=abc" },
      { kind: "text", itemId: "i9", title: "Thanks" },
      {
        kind: "question", itemId: "i10", title: "Stars",
        question: { questionId: "q10", required: false, type: "rating", levels: 5, icon: "heart" },
      },
      // Kinds Google adds after these types are read as what is known of them.
      { kind: "question", itemId: "i11", title: "Newer", question: { questionId: "q11", required: false, type: "other" } },
      { kind: "other", itemId: "i12", title: "Mystery" },
    ]);
  });

  it("leaves the publish state out for a form older than publishing, and defaults the rest", () => {
    expect(formOf({ formId: "old", info: { title: "Old" } })).toEqual({
      formId: "old", title: "Old", documentTitle: "Old", responderUrl: "", isQuiz: false,
      emailCollection: "none", items: [],
    });
  });
});

describe("responseOf", () => {
  const RESPONSE: RestFormResponse = {
    responseId: "r1",
    createTime: "2026-12-01T10:00:00.000Z",
    lastSubmittedTime: "2026-12-02T10:00:00.000Z",
    respondentEmail: "sam@example.com",
    totalScore: 2,
    // Keyed by question ID, in no order of the form's.
    answers: {
      q4: { questionId: "q4", textAnswers: { answers: [{ value: "More coffee" }] } },
      gone: { questionId: "gone", textAnswers: { answers: [{ value: "Deleted since" }] } },
      q3b: { questionId: "q3b", textAnswers: { answers: [{ value: "Good" }, { value: "Bad" }] } },
      q1: {
        questionId: "q1", grade: { score: 2, correct: true, feedback: { text: "Nice" } },
        textAnswers: { answers: [{ value: "Lisbon" }] },
      },
      q5: {
        questionId: "q5",
        fileUploadAnswers: { answers: [{ fileId: "f1", fileName: "beach.jpg", mimeType: "image/jpeg" }] },
      },
      q2: { questionId: "q2", grade: {}, textAnswers: { answers: [{ value: "4" }] } },
    },
  };

  it("labels each answer by its question, in the form's order, then answers to deleted questions", () => {
    expect(responseOf(RESPONSE, questionLabels(FORM))).toEqual({
      responseId: "r1",
      createdAt: "2026-12-01T10:00:00.000Z",
      lastSubmittedAt: "2026-12-02T10:00:00.000Z",
      respondentEmail: "sam@example.com",
      totalScore: 2,
      answers: [
        {
          questionId: "q1", question: "Which city?", values: ["Lisbon"],
          grade: { score: 2, correct: true, feedback: "Nice" },
        },
        // A graded answer Google scored 0 and marked incorrect omits both.
        { questionId: "q2", question: "How was it?", values: ["4"], grade: { score: 0, correct: false } },
        { questionId: "q3b", question: "Rate the sessions [Afternoon]", values: ["Good", "Bad"] },
        { questionId: "q4", question: "Anything else?", values: ["More coffee"] },
        {
          questionId: "q5", question: "Photos", values: [],
          files: [{ fileId: "f1", name: "beach.jpg", mimeType: "image/jpeg" }],
        },
        { questionId: "gone", values: ["Deleted since"] },
      ],
    });
  });

  it("reads a response never edited, with no email or score", () => {
    expect(responseOf({ responseId: "r2", createTime: "2026-12-03T00:00:00Z" }, questionLabels(FORM))).toEqual({
      responseId: "r2", createdAt: "2026-12-03T00:00:00Z", lastSubmittedAt: "2026-12-03T00:00:00Z", answers: [],
    });
  });
});
