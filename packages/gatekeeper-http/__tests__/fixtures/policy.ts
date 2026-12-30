import { addTo, definePolicy } from "../../src/policy";
import type { Api } from "./generated/api.d.ts";

const inProject = { project: { read: "GET /issues/{issue}", from: "response:project.id" } } as const;

/** The self-test's gatekeeper: a made-up issue tracker, bound to an account and maybe one project. */
export const policy = definePolicy<Api>()({
  provider: "Tracker",
  baseUrl: "https://api.tracker.test/v1",
  bind: ["project"],
  everyRead: [{ account: "binding:account" }],
  redact: ["webhook_secret", "api_token"],
  reads: {
    "GET /projects": {
      title: "Projects",
      subresources: [{ project: "response:[].id" }],
      bind: { project: "response:[].id" },
      waive: { "*.key": "The short name in issue keys" },
    },
    "GET /projects/{project}": {
      title: "Project {project}",
      subresources: [{ project: "path:project" }],
      waive: { "*.key": "The short name in issue keys" },
      providerErrors: true,
    },
    "GET /projects/{project}/issues": {
      title: "Issues of {project}",
      subresources: [{ project: "path:project" }, { project: "path:project", issue: "response:items[].id" }],
    },
    "GET /issues/{issue}": {
      title: "Issue {issue}",
      subresources: [{ project: "response:project.id", issue: "response:id" }],
      bind: { project: "response:project.id" },
    },
    "GET /issues/{issue}/log": {
      title: "Log of {issue}", text: true, bind: inProject,
      subresources: [{ issue: "path:issue" }],
    },
  },
  writes: {
    "POST /projects/{project}/issues": {
      kind: { tag: "create-issue", label: "Create issues" },
      autoApprovable: true, retryPolicy: "never",
      card: ({ body, path }) => ({
        title: `Create "${body.title}"`, intro: "Creates an issue.",
        fields: [{ label: "Project", text: path.project }, { label: "Title", text: String(body.title) }],
      }),
      subresources: [{ project: "path:project" }],
      overlay: {
        "GET /projects/{project}/issues": (list, { id, input }, { query }) => {
          if (query.state === "closed") return list;
          return { ...list, items: addTo(list.items ?? [], { id, title: input.body.title, state: "open" }, { page: query.page }) };
        },
      },
    },
    "PATCH /issues/{issue}": {
      kind: { tag: "edit-issue", label: "Edit issues" },
      autoApprovable: ({ body }) => body.state !== "closed", retryPolicy: "idempotent",
      bind: inProject,
      card: ({ body, path }) => ({ title: `Edit ${path.issue}`, fields: [{ label: "Change", json: body }] }),
      state: async ({ path }, read) => (await read(`/issues/${encodeURIComponent(path.issue)}`) as { title?: string }).title,
      subresources: [{ issue: "path:issue" }],
      overlay: { "GET /issues/{issue}": (issue, { input }) => ({ ...issue, ...input.body }) },
      compare: async ({ path, body }, read) => {
        const live = await read(`/issues/${encodeURIComponent(path.issue)}`) as { title?: string };
        return {
          comparison: [{ label: "Title", before: live.title ?? "", after: body.title ?? live.title ?? "" }],
          subresources: [],
        };
      },
      check: ({ body }) => body.title === "forbidden" ? { refuse: "that title is reserved" } : undefined,
    },
    "POST /issues/{issue}/attachments": {
      kind: { tag: "attach", label: "Attach files" },
      autoApprovable: false, retryPolicy: "never", bind: inProject,
      card: ({ path, files }) => ({ title: `Attach ${files.length} files to ${path.issue}` }),
    },
  },
});
