// Dev only: synthetic usage history for trying the admin Usage pages locally. UsageDurableObject
// runs it once, under `pnpm dev-server` with USAGE_DEMO_SEED set (see #seedDemoOnce() in
// usage.ts), through dev-worker.ts, the entrypoint only the dev server builds. Everything it
// writes is made up: people at example.com, their workspaces, model spend and blueprints. Real
// activity lands on top of it.

import type {
  AdminUsageConnectionSource, AdminUsagePurpose, NamedUser,
} from "@gadgets/workshop-shared/api";
import type { UserDirectoryActivity, WorkspaceDirectoryEntry } from "./user-directory.js";
import { usageDay, type BlueprintUseKind, type UsageEvent, type UsageRow,
  type UsageStore } from "./usage-store.js";

const DAY_MS = 24 * 60 * 60_000;
const HISTORY_DAYS = 90;

/** What the seed writes through: the directory's sync methods (whose writes the caller may send
 * after the seed returns) and the usage store. */
export type UsageDemoTarget = {
  syncUser(record: { id: string; name: string }, rev: number, activity?: UserDirectoryActivity):
      void;
  syncWorkspace(entry: WorkspaceDirectoryEntry, rev: number): void;
  store: UsageStore;
  sql: SqlStorage;
};

const NAMES = [
  "Maya Patel", "Liam O'Connor", "Sofia Rossi", "Noah Kim", "Aisha Bello", "Ethan Walker",
  "Hannah Schmidt", "Lucas Moreau", "Priya Nair", "Diego Alvarez", "Chloe Martin", "Kenji Tanaka",
  "Amara Okafor", "Oliver Brown", "Isabella Garcia", "Mateo Fernandez", "Zoe Clarke",
  "Arjun Mehta", "Emma Johansson", "Samuel Adeyemi", "Grace Liu", "Benjamin Cohen",
  "Fatima Haddad", "Jack Thompson", "Leila Karimi", "Daniel Novak", "Ava Wilson", "Ravi Shankar",
  "Mia Andersson", "Tomás Silva", "Nora Lindqvist", "Omar Farouk", "Ella Murphy", "Hugo Lambert",
  "Yuki Sato", "Carmen Ortiz", "Felix Wagner", "Sara Haile", "Isaac Mensah", "Lucy Evans",
];

// How a person uses the Workshop: how likely they are to show up on a weekday, to build when
// they do, how many turns a building day has, and which models they favour.
type Persona = {
  presence: number;
  builds: number;
  turns: [number, number];
  models: [string, number][];
  automations: number;
};

const PERSONAS: Record<string, Persona> = {
  heavy: { presence: 0.92, builds: 0.9, turns: [8, 30], automations: 0.6, models: [
    ["claude-opus-5-5", 6], ["claude-sonnet-5-5", 3], ["gpt-5.2", 1]] },
  builder: { presence: 0.75, builds: 0.6, turns: [2, 12], automations: 0.3, models: [
    ["claude-sonnet-5-5", 6], ["claude-opus-5-5", 1], ["gpt-5.2", 2], ["gemini-3-pro", 1],
    ["claude-haiku-5-5", 1]] },
  casual: { presence: 0.45, builds: 0.3, turns: [1, 5], automations: 0.1, models: [
    ["claude-sonnet-5-5", 4], ["claude-haiku-5-5", 3], ["gpt-5.2-mini", 2],
    ["@cf/meta/llama-4-scout-17b-16e-instruct", 1], ["@cf/openai/gpt-oss-120b", 1]] },
  user: { presence: 0.3, builds: 0.03, turns: [1, 2], automations: 0, models: [
    ["claude-haiku-5-5", 3], ["claude-sonnet-5-5", 2], ["gpt-5.2-mini", 1]] },
};

// Dollars per million tokens: input, output, cache read, cache write.
const PRICES: Record<string, [number, number, number, number]> = {
  "claude-opus-5-5": [5, 25, 0.5, 6.25],
  "claude-sonnet-5-5": [3, 15, 0.3, 3.75],
  "claude-haiku-5-5": [1, 5, 0.1, 1.25],
  "gpt-5.2": [1.25, 10, 0.125, 0],
  "gpt-5.2-mini": [0.25, 2, 0.025, 0],
  "gemini-3-pro": [2, 12, 0.2, 0],
  "@cf/meta/llama-4-scout-17b-16e-instruct": [0.27, 0.85, 0, 0],
  "@cf/openai/gpt-oss-120b": [0.35, 0.75, 0, 0],
};

const WORKSPACE_TITLES = [
  "Expense Tracker", "Team Standup Board", "Customer Interview Notes", "Incident Timeline",
  "Sales Pipeline", "Hiring Scorecard", "Release Checklist", "Office Snack Poll",
  "Quarterly OKRs", "Support Triage", "Budget Planner", "Vendor Contracts", "Onboarding Guide",
  "Design Review Queue", "Travel Requests", "On-call Handoff", "Feature Flags Audit",
  "Weekly Metrics", "Partner Directory", "Bug Bash Leaderboard", "Content Calendar",
  "Meeting Notes", "Lunch Roulette", "Laptop Inventory", "Campaign Tracker",
];

// What people call the gadgets they make, each its own thing, handed out in turn (see
// gadgetTitles()).
const GADGET_TITLES = [
  "Receipt Scanner", "Mileage Log", "Who's Out Today", "Standup Roulette", "PR Review Nudger",
  "Deploy Freeze Calendar", "Quote Calculator", "Renewal Reminders", "Interview Debrief Form",
  "Candidate Pipeline", "Pager Rotation", "Postmortem Writer", "Snack Requests",
  "Desk Booking", "Visitor Sign-in", "Okta Access Requests", "Shipping Label Printer",
  "Churn Watchlist", "NPS Comments", "Weekly Wins", "Board Deck Numbers", "Invoice Chaser",
  "Contract Redliner", "SOC 2 Evidence", "Phishing Reports", "Laptop Returns",
  "Release Notes Draft", "Changelog Feed", "Roadmap Voting", "Bug Triage Queue",
  "Flaky Test Finder", "Cloud Bill Breakdown", "Domain Expiry Watch", "Status Page Updater",
  "Customer Call Prep", "Account Health", "Lead Router", "Webinar Signups", "Event Budget",
  "Swag Orders", "Brand Asset Finder", "Blog Ideas", "SEO Keyword Notes", "Social Post Queue",
  "Press Mentions", "Translation Requests", "Glossary", "Team Birthdays", "Kudos Wall",
  "1:1 Agenda", "Goal Check-ins", "Training Tracker", "Policy Lookup", "Benefits FAQ",
  "Offer Letter Builder", "Referral Bonuses", "Commission Calculator", "Price Book",
  "Discount Approvals", "RFP Answers", "Security Questionnaire", "Partner Leads",
  "Support Macros", "Refund Approvals", "Escalation Log", "Ticket Heatmap", "SLA Timer",
  "Warranty Claims", "Inventory Counts", "Purchase Orders", "Supplier Scorecard",
  "Fleet Maintenance", "Room Thermostat Log", "Parking Passes", "Mail Room Pickup",
  "Coffee Order", "Book Club Picks", "Running Club Miles", "Volunteer Days", "Carbon Footprint",
  "Grant Deadlines", "Board Minutes", "Cap Table View", "Runway Model", "Burn Chart",
  "Headcount Plan", "Org Chart", "Seating Map", "IT Asset Register", "License Seats",
  "Password Rotation", "Onboarding Buddy Match", "Exit Interviews", "Survey Results",
  "Feature Request Inbox", "Beta Tester List", "App Store Reviews", "Crash Digest",
  "Uptime Report", "Latency Alerts", "Query Cost Watch", "Data Request Form", "KPI Glossary",
  "Experiment Results", "Pricing Page Tests", "Sprint Retro", "Story Points", "Demo Day Signups",
  "Hackathon Teams", "Office Hours", "Mentor Matching", "Reading List", "Meeting Cost Meter",
  "Focus Time Blocker", "Timezone Planner", "Travel Per Diem", "Visa Tracker",
  "Conference Talks", "Speaker Bios", "Patent Ideas", "Legal Holds", "NDA Tracker",
  "Trademark Watch", "Customer Logos", "Case Study Drafts", "Win/Loss Notes",
  "Competitor Pricing", "Territory Map", "Quota Attainment", "Forecast Call Notes",
];

// The output format a bundled blueprint's gadgets are built as (BlueprintOutput.id).
const BUNDLED_OUTPUTS: Record<string, string> = {
  "Workspace Docs": "document", "Workspace Sheets": "spreadsheet", "Workspace Slides": "slides",
};

type DemoGadget = { title: string; created: number; output?: string };
type DemoWorkspace = { id: string; title: string; created: number; lastActive: number;
  gadgets: DemoGadget[] };

// Blueprints: title, how popular, whether the deployment ships with it, and build cost. The
// bundled ones keep their real ids (see packages/bundled-blueprints), so that gadgets made from
// them locally count towards the same blueprints.
const BUNDLED_IDS: Record<string, string> = {
  "Workspace Docs": "format.document",
  "Workspace Sheets": "format.spreadsheet",
  "Workspace Slides": "format.slides",
};
const BLUEPRINTS: [string, number, boolean, number][] = [
  ["Workspace Docs", 9, true, 0],
  ["Workspace Sheets", 7, true, 0],
  ["Workspace Slides", 4, true, 0],
  ["Expense Report Builder", 8, false, 46.2],
  ["Standup Bot", 7, false, 18.75],
  ["Incident Postmortem", 5, false, 64.1],
  ["Customer Feedback Inbox", 5, false, 32.4],
  ["PTO Calendar", 4, false, 12.9],
  ["Sales Deal Desk", 3, false, 88.3],
  ["Interview Kit", 3, false, 27.6],
  ["Release Notes Writer", 3, false, 9.8],
  ["OKR Tracker", 2, false, 41.0],
  ["Vendor Risk Review", 2, false, 120.5],
  ["Team Directory", 2, false, 6.4],
  ["Launch Checklist", 1, false, 15.2],
];

// Connections: vendor ids as the deployment binds them (GATEKEEPER_<ID>), how much each is used,
// and its resource types and action kinds with their weights.
const VENDORS: [string, number, [string, number][], [string, number][]][] = [
  ["google", 10, [["spreadsheet", 5], ["drive-file", 4], ["calendar", 3], ["gmail", 3],
    ["document", 2]], [["Edit cells", 4], ["Create event", 2], ["Send email", 1]]],
  ["github", 6, [["repository", 5], ["issue", 4], ["pull-request", 3]],
    [["Create issue", 3], ["Comment", 3], ["Push commits", 2]]],
  ["microsoft", 5, [["sharepoint-file", 4], ["outlook-mail", 3], ["calendar", 2]],
    [["Send email", 2], ["Upload file", 1]]],
  ["slack", 5, [["conversation", 5], ["thread", 3]], [["Post message", 4], ["React", 1]]],
  ["websearch", 7, [["search", 1]], []],
  ["linear", 3, [["issue", 4], ["project", 1]], [["Create issue", 3], ["Update issue", 2]]],
  ["notion", 2, [["page", 3], ["database", 2]], [["Edit page", 2]]],
  ["mcp", 2, [["server", 1]], [["Call tool", 2]]],
  ["x", 1, [["account", 1]], [["Post", 1]]],
];

// Hands out GADGET_TITLES in a fixed scattered order, skipping one the workspace already has or
// that is its own title, so that no title is reused until all have been.
function gadgetTitles(): (workspace: { title: string; gadgets: { title: string }[] }) => string {
  let n = 0;
  return workspace => {
    for (;;) {
      let title = GADGET_TITLES[(n++ * 37) % GADGET_TITLES.length];
      if (title !== workspace.title && !workspace.gadgets.some(gadget => gadget.title === title)) {
        return title;
      }
    }
  };
}

// A deterministic generator, so the seed is the same each time.
function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Write ~90 days of synthetic usage ending on `now`'s day. */
export function seedUsageDemo(target: UsageDemoTarget, now: number): void {
  let rand = random(20261212);
  let between = (low: number, high: number) => low + Math.floor(rand() * (high - low + 1));
  let pick = <T>(items: [T, number][]): T => {
    let total = items.reduce((sum, [, weight]) => sum + weight, 0);
    let at = rand() * total;
    for (let [item, weight] of items) {
      if ((at -= weight) < 0) return item;
    }
    return items[items.length - 1][0];
  };
  let pickIndex = (weights: number[]) => {
    let at = rand() * weights.reduce((sum, weight) => sum + weight, 0);
    for (let [i, weight] of weights.entries()) {
      if ((at -= weight) < 0) return i;
    }
    return weights.length - 1;
  };
  let today = Math.floor(now / DAY_MS) * DAY_MS;
  let first = today - (HISTORY_DAYS - 1) * DAY_MS;
  let gadgetTitle = gadgetTitles();

  // Rows by workspace, rolled up by key as the store rolls them up.
  let record = (workspaceId: string, ...events: UsageEvent[]) =>
    target.store.record({ workspaceId, type: "events", events });
  let rows = new Map<string, Map<string, UsageRow>>();
  let add = (workspace: string, row: UsageRow) => {
    let byKey = rows.get(workspace);
    if (!byKey) rows.set(workspace, byKey = new Map());
    let key = JSON.stringify([row.day, row.userId, row.model, row.purpose]);
    let sum = byKey.get(key);
    if (!sum) return void byKey.set(key, row);
    for (let field of ["calls", "turns", "input", "output", "cacheRead", "cacheWrite", "cost",
                       "confirmedCost"] as const) {
      sum[field] += row[field];
    }
  };
  // `calls` calls to `model` with about `size` tokens of prompt each.
  let charge = (workspace: string, day: number, userId: string, model: string,
                purpose: AdminUsagePurpose, calls: number, size: number, turns = 0) => {
    let [inPrice, outPrice, readPrice, writePrice] = PRICES[model];
    let prompt = calls * size;
    let cacheRead = readPrice ? Math.round(prompt * (0.55 + rand() * 0.3)) : 0;
    let cacheWrite = writePrice ? Math.round(prompt * 0.08) : 0;
    let input = prompt - cacheRead - cacheWrite;
    let output = calls * between(250, 1800);
    let cost = (input * inPrice + output * outPrice + cacheRead * readPrice +
        cacheWrite * writePrice) / 1e6;
    // AI Gateway prices most of it; the last day's costs are still landing.
    let confirmedCost = day < today && rand() < 0.9 ? cost : 0;
    add(workspace, {
      day: usageDay(day), userId, model, purpose, calls, turns, input, output, cacheRead,
      cacheWrite, cost, confirmedCost,
    });
  };

  // The gadget a workspace's hooks wake: of three or more, the last, which no one opens (a job
  // that runs in the background); else the first.
  let background = (workspace: DemoWorkspace) =>
    workspace.gadgets.length >= 3 ? String(workspace.gadgets.length) : "1";

  let people = NAMES.map((name, i) => {
    let id = `${name.toLowerCase().replace(/[^a-z ]/g, "").replace(/ /g, ".")}@example.com`;
    let persona = i < 3 ? "heavy" : i < 14 ? "builder" : i < 24 ? "casual" : "user";
    // A third were here from the start; the rest joined over the quarter, faster lately.
    let joined = i % 3 === 0 ? first - between(10, 120) * DAY_MS
      : first + Math.floor(Math.sqrt(rand()) * (HISTORY_DAYS - 5)) * DAY_MS;
    let workspaces = Array.from({ length: persona === "user" ? 1 : between(2, 5) },
        (_, n): DemoWorkspace => {
          let title = WORKSPACE_TITLES[(i * 7 + n * 3) % WORKSPACE_TITLES.length];
          let created = Math.max(joined, first - 30 * DAY_MS) + n * between(1, 12) * DAY_MS;
          let workspace: DemoWorkspace = {
            id: `demo-${i}-${n}`.padEnd(64, "0"), title, created, lastActive: 0, gadgets: [],
          };
          // Gadgets it held before the seed's history, the first of them for a builder.
          for (let g = persona === "user" ? 0 : between(0, 2); g > 0; g--) {
            workspace.gadgets.push({ title: gadgetTitle(workspace), created });
          }
          return workspace;
        });
    // A few stopped coming a month or so in, and a few more in the last few weeks, so that some
    // active this month were not this week.
    let left = i % 10 === 9 ? first + between(25, 50) * DAY_MS
      : i % 10 === 4 && joined < first + (HISTORY_DAYS - 40) * DAY_MS ? first + between(HISTORY_DAYS - 25, HISTORY_DAYS - 9) * DAY_MS
      : Infinity;
    return { id, name, persona: PERSONAS[persona], joined, left, workspaces, lastLogin: 0 };
  });

  // The team's shared tools: a builder's first gadget, opened by others, a few of them widely.
  let shared = people.filter((person, i) => person.persona.builds >= 0.6 && i % 2 === 0)
      .map(person => {
        let workspace = person.workspaces[0];
        if (workspace.gadgets.length === 0) {
          workspace.gadgets.push({ title: gadgetTitle(workspace), created: workspace.created });
        }
        return { owner: person.id, workspace };
      });
  // Those a workspace came with, made by its owner when it was made in the seed's history.
  for (let person of people) {
    for (let workspace of person.workspaces) {
      workspace.gadgets.forEach((gadget, n) => {
        if (gadget.created < first || gadget.created > Math.min(today, person.left)) return;
        record(workspace.id, { type: "gadgetCreated", day: usageDay(gadget.created),
          userId: person.id, count: 1, gadgetId: String(n + 1) });
      });
    }
  }
  // Makes a gadget in `workspace` on `day`, made permanent by `userId`.
  let makeGadget = (workspace: DemoWorkspace, day: number, userId: string, output?: string) => {
    workspace.gadgets.push(
        { title: gadgetTitle(workspace), created: day, ...output && { output } });
    record(workspace.id, { type: "gadgetCreated", day: usageDay(day), userId, count: 1,
      gadgetId: String(workspace.gadgets.length) });
  };

  // `calls` calls to a connection, of a vendor picked by how much each is used.
  let call = (workspaceId: string, day: number, userId: string,
              source: AdminUsageConnectionSource, calls: number, gadgetId?: string) => {
    // A gadget calls the one or two services it was built on; a chat, whatever it needs.
    let weights = VENDORS.map(([, weight]) => weight);
    if (gadgetId !== undefined) {
      let hash = [...workspaceId + gadgetId].reduce(
          (sum, char) => (sum * 31 + char.charCodeAt(0)) >>> 0, 7);
      let own = [hash % VENDORS.length, (hash >> 4) % 3];
      weights = weights.map((weight, i) => own.includes(i) ? weight : 0);
    }
    let [vendor, , resources, actions] = VENDORS[pickIndex(weights)];
    let resource = pick(resources);
    // Automations do more than they read: they send the digest, file the issue.
    let writes = actions.length > 0
      ? Math.floor(calls * rand() * (source === "automation" ? 0.6 : 0.3)) : 0;
    let read: UsageEvent = { type: "connectionCall", day: usageDay(day), vendor, source, userId,
      kind: "read", resource, calls: calls - writes, ...gadgetId !== undefined && { gadgetId } };
    record(workspaceId, read, ...writes > 0
      ? [{ ...read, kind: "action" as const, calls: writes, action: pick(actions) }] : []);
  };

  let markActive = (workspace: { id: string; lastActive: number }, day: number) => {
    record(workspace.id, { type: "opened", day: usageDay(day) });
    workspace.lastActive = Math.max(workspace.lastActive, day + 15 * 3_600_000);
  };

  for (let day = first; day <= today; day += DAY_MS) {
    let weekday = new Date(day).getUTCDay();
    let weekend = weekday === 0 || weekday === 6;
    // Grows over the quarter, from about two thirds of today's rate.
    let growth = 0.65 + 0.35 * (day - first) / (today - first);
    for (let person of people) {
      if (day < person.joined || day > person.left) continue;
      let { persona } = person;
      if (rand() > persona.presence * growth * (weekend ? 0.22 : 1)) continue;
      target.store.recordActive(person.id, usageDay(day));
      person.lastLogin = day + between(7, 18) * 3_600_000;
      let open = person.workspaces.filter(workspace => workspace.created <= day);
      if (open.length === 0) continue;
      let workspace = open[Math.min(open.length - 1, Math.floor(rand() ** 0.5 * open.length))];
      markActive(workspace, day);
      if (rand() < persona.builds) {
        let turns = between(...persona.turns);
        let model = pick(persona.models);
        charge(workspace.id, day, person.id, model, "chat", turns * between(3, 9),
            between(9_000, 45_000), turns);
        charge(workspace.id, day, person.id, "claude-haiku-5-5", "housekeeping",
            between(1, 3), 1_500);
        if (rand() < 0.35) {
          makeGadget(workspace, day, person.id);
        } else if (workspace.gadgets.length > 0 && rand() < 0.5) {
          // Merging changes to a gadget it has is building too; some days are only chat.
          record(workspace.id, { type: "built", day: usageDay(day), userId: person.id });
        }
        // Their turns call connections, most of them reads.
        for (let n = between(0, Math.ceil(turns / 2)); n > 0; n--) {
          call(workspace.id, day, person.id, "chat", between(1, 6));
        }
        // Now and then a turn spawns agents, which do their own share of the work.
        if (rand() < 0.15) {
          charge(workspace.id, day, person.id, model, "agent", between(4, 20),
              between(8_000, 30_000), between(1, 3));
          call(workspace.id, day, person.id, "agent", between(1, 8));
        }
      }
      // The gadgets they open: their own mostly, and the team's shared tools.
      let opened = open.filter(own => own.gadgets.length > 0);
      for (let n = between(0, 2); n > 0 && opened.length > 0; n--) {
        let own = opened[between(0, opened.length - 1)];
        let gadget = String(between(1, own.gadgets.length - Number(background(own) !== "1")));
        record(own.id, { type: "gadgetOpened", day: usageDay(day), gadgetId: gadget,
          userId: person.id, other: false });
        if (rand() < 0.3) call(own.id, day, person.id, "gadget", between(1, 8), gadget);
      }
      if (shared.length > 0 && rand() < 0.45) {
        let tool = shared[Math.floor(rand() ** 2 * shared.length)];
        if (tool.owner !== person.id && tool.workspace.created <= day) {
          record(tool.workspace.id, { type: "gadgetOpened", day: usageDay(day), gadgetId: "1",
            userId: person.id, other: true });
          if (rand() < 0.5) call(tool.workspace.id, day, person.id, "gadget", between(1, 5), "1");
          // Now and then a collaborator builds there too.
          if (person.persona.builds >= 0.3 && rand() < 0.04) {
            makeGadget(tool.workspace, day, person.id);
          }
        }
      }
      // A gadget's own model calls, on the days it is used, by those who build gadgets.
      if (persona.builds >= 0.3 && rand() < 0.25) {
        charge(workspace.id, day, person.id, "claude-haiku-5-5", "gadget", between(3, 60),
            2_500);
      }
    }
    // Automations run every day, weekends included.
    for (let person of people) {
      if (day < person.joined || day > person.left || person.persona.automations === 0) continue;
      let workspace = person.workspaces[0];
      if (workspace.created > day || rand() > person.persona.automations) continue;
      let turns = between(1, 4);
      charge(workspace.id, day, person.id, pick([["claude-haiku-5-5", 3],
        ["claude-sonnet-5-5", 1]]), "automation", turns * between(2, 6), 6_000, turns);
      // A schedule or event wakes a gadget, if it has one, which calls its connections.
      let gadget = workspace.gadgets.length > 0 ? background(workspace) : undefined;
      if (gadget) {
        record(workspace.id,
            { type: "gadgetRun", day: usageDay(day), gadgetId: gadget, runs: between(1, 6) });
      }
      call(workspace.id, day, person.id, "automation", between(2, 12), gadget);
    }
  }

  // Blueprints: published by builders, then made into gadgets more as they catch on.
  let builders = people.filter(person => person.persona.builds >= 0.35);
  BLUEPRINTS.forEach(([title, popularity, bundled, buildCost], i) => {
    let author = bundled ? undefined : builders[(i * 5) % builders.length];
    let published = bundled ? first - 60 * DAY_MS : first + between(0, 70) * DAY_MS;
    let blueprintId = BUNDLED_IDS[title] ?? `demo-blueprint-${i}`;
    target.sql.exec(
      `INSERT INTO blueprint_refs
         (blueprint_id, title, author_id, author_name, bundled, build_cost, published)
       VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (blueprint_id) DO NOTHING`,
      blueprintId, title, author?.id ?? null, author?.name ?? null, bundled ? 1 : 0,
      bundled ? null : buildCost, bundled ? null : usageDay(published));
    let authorName: NamedUser | undefined = author && { id: author.id, name: author.name };
    // Publishing it is building.
    if (author && published >= first) {
      record(author.workspaces[0].id,
          { type: "built", day: usageDay(published), userId: author.id });
    }
    for (let day = Math.max(first, published); day <= today; day += DAY_MS) {
      let age = (day - published) / DAY_MS;
      let weekend = [0, 6].includes(new Date(day).getUTCDay());
      if (rand() > popularity * 0.05 * Math.min(1, 0.3 + age / 30) * (weekend ? 0.3 : 1)) {
        continue;
      }
      let adopter = people[between(0, people.length - 1)];
      if (adopter.joined > day || adopter.left < day) continue;
      let kind: BlueprintUseKind = pick([["workspace", 11], ["added", 6], ["applied", 3]]);
      let workspace: DemoWorkspace;
      if (kind === "workspace") {
        let made: DemoWorkspace = { id: `demo-bp-${i}-${day / DAY_MS}`.padEnd(64, "0"), title,
          created: day, lastActive: 0, gadgets: [] };
        adopter.workspaces.push(made);
        workspace = made;
      } else {
        workspace = adopter.workspaces[0];
      }
      // A new workspace or an agent's adding it makes a gadget; applying it makes none.
      if (kind !== "applied") makeGadget(workspace, day, adopter.id, BUNDLED_OUTPUTS[title]);
      markActive(workspace, day);
      target.store.recordActive(adopter.id, usageDay(day));
      adopter.lastLogin = Math.max(adopter.lastLogin, day + 10 * 3_600_000);
      record(workspace.id, { type: "blueprintUsed", blueprintId, title,
        ...authorName && { author: authorName }, day: usageDay(day), userId: adopter.id, kind });
      // Adapting it: a little spend over the next few days, far less than building it.
      for (let after = 0; after < between(0, 3) && day + after * DAY_MS <= today; after++) {
        let at = day + after * DAY_MS;
        let turns = between(1, 4);
        target.store.recordActive(adopter.id, usageDay(at));
        charge(workspace.id, at, adopter.id, "claude-sonnet-5-5", "chat", turns * 3, 12_000,
            turns);
      }
    }
  });

  for (let [workspaceId, byKey] of rows) {
    record(workspaceId, ...[...byKey.values()].map(row => ({ type: "model" as const, ...row })));
  }
  // Who can reach each gadget: the shared tools by a link or their collaborators, a few others
  // shared with a teammate or two, the rest private. The workspace's members are as many of the
  // people after its owner as its most shared gadget has collaborators.
  let tools = new Set(shared.map(tool => tool.workspace));
  people.forEach((person, i) => {
    for (let [w, workspace] of person.workspaces.entries()) {
      let gadgets = workspace.gadgets.map((gadget, n) => {
        let tool = n === 0 && tools.has(workspace);
        let collaborators = tool ? 2 + (i * 3) % 7 : (i + w + n) % 5 === 0 ? 1 + (i + n) % 2 : 0;
        return {
          gadgetId: String(n + 1), title: gadget.title, created: usageDay(gadget.created),
          ...gadget.output && { output: gadget.output },
          sharing: tool && i % 3 !== 1 ? "link" as const
            : collaborators > 0 ? "shared" as const : "private" as const,
          collaborators,
        };
      });
      let members = Array.from({ length: Math.max(0, ...gadgets.map(g => g.collaborators)) },
          (_, k) => people[(i + 1 + k) % people.length]!.id);
      target.store.record({ workspaceId: workspace.id, type: "about", about: {
        title: workspace.title, owner: person.id, created: usageDay(workspace.created),
        sharing: gadgets.some(gadget => gadget.sharing === "link") ? "link"
          : members.length > 0 ? "shared" : "private",
        members, gadgets,
      } });
    }
  });
  for (let person of people) {
    target.syncUser({ id: person.id, name: person.name }, 0, {
      created: new Date(person.joined),
      ...person.lastLogin > 0 && { lastLogin: new Date(person.lastLogin) },
    });
    for (let workspace of person.workspaces) {
      target.syncWorkspace({
        id: workspace.id, title: workspace.title, ownerId: person.id,
        created: new Date(workspace.created),
        ...workspace.lastActive > 0 && { lastActive: new Date(workspace.lastActive) },
      }, 1);
    }
  }
}
