// Dev only: synthetic usage history for trying the admin Usage pages locally. The directory runs
// it once, under `pnpm dev-server` with USAGE_DEMO_SEED set (see seedUsageDemoOnce() in
// user-directory.ts); no deployment sets either. Everything it writes is made up: people at
// example.com, their workspaces, model spend and blueprints. Real activity lands on top of it.

import type { AdminUsagePurpose, NamedUser } from "@gadgets/workshop-shared/api";
import type { UserDirectoryActivity, WorkspaceDirectoryEntry } from "./user-directory.js";
import { usageDay, type BlueprintUseKind, type UsageRow, type UsageStore } from "./usage-store.js";

const DAY_MS = 24 * 60 * 60_000;
const HISTORY_DAYS = 90;

/** What the seed writes through: the directory's own sync methods and its usage store. */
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
  let today = Math.floor(now / DAY_MS) * DAY_MS;
  let first = today - (HISTORY_DAYS - 1) * DAY_MS;

  // Rows by workspace, rolled up by key as the store rolls them up.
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

  let people = NAMES.map((name, i) => {
    let id = `${name.toLowerCase().replace(/[^a-z ]/g, "").replace(/ /g, ".")}@example.com`;
    let persona = i < 3 ? "heavy" : i < 14 ? "builder" : i < 24 ? "casual" : "user";
    // A third were here from the start; the rest joined over the quarter, faster lately.
    let joined = i % 3 === 0 ? first - between(10, 120) * DAY_MS
      : first + Math.floor(Math.sqrt(rand()) * (HISTORY_DAYS - 5)) * DAY_MS;
    let workspaces = Array.from({ length: persona === "user" ? 1 : between(2, 5) }, (_, n) => ({
      id: `demo-${i}-${n}`.padEnd(64, "0"),
      title: WORKSPACE_TITLES[(i * 7 + n * 3) % WORKSPACE_TITLES.length],
      created: Math.max(joined, first - 30 * DAY_MS) + n * between(1, 12) * DAY_MS,
      lastActive: 0,
    }));
    // A few stopped coming a month or so in.
    let left = i % 10 === 9 ? first + between(25, 50) * DAY_MS : Infinity;
    return { id, name, persona: PERSONAS[persona], joined, left, workspaces, lastLogin: 0 };
  });

  let markActive = (workspace: { id: string; lastActive: number }, day: number) => {
    target.store.recordWorkspaceDay(workspace.id, usageDay(day));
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
      target.store.recordActiveDay(person.id, usageDay(day));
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
        if (rand() < 0.22) {
          target.store.record({ workspaceId: workspace.id,
            gadgetsCreated: [{ day: usageDay(day), userId: person.id, count: 1 }] });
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
    }
  }

  // Blueprints: published by builders, then made into gadgets more as they catch on.
  let builders = people.filter(person => person.persona.builds >= 0.35);
  BLUEPRINTS.forEach(([title, popularity, bundled, buildCost], i) => {
    let author = bundled ? undefined : builders[(i * 5) % builders.length];
    let published = bundled ? first - 60 * DAY_MS : first + between(0, 70) * DAY_MS;
    let blueprintId = BUNDLED_IDS[title] ?? `demo-blueprint-${i}`;
    target.sql.exec(
      `INSERT INTO blueprint_refs (blueprint_id, title, author_id, author_name, bundled, build_cost)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (blueprint_id) DO NOTHING`,
      blueprintId, title, author?.id ?? null, author?.name ?? null, bundled ? 1 : 0,
      bundled ? null : buildCost);
    let authorName: NamedUser | undefined = author && { id: author.id, name: author.name };
    for (let day = Math.max(first, published); day <= today; day += DAY_MS) {
      let age = (day - published) / DAY_MS;
      let weekend = [0, 6].includes(new Date(day).getUTCDay());
      if (rand() > popularity * 0.05 * Math.min(1, 0.3 + age / 30) * (weekend ? 0.3 : 1)) {
        continue;
      }
      let adopter = people[between(0, people.length - 1)];
      if (adopter.joined > day) continue;
      let kind: BlueprintUseKind = pick([["workspace", 11], ["added", 6], ["applied", 3]]);
      let workspace: { id: string; lastActive: number };
      if (kind === "workspace") {
        let made = { id: `demo-bp-${i}-${day / DAY_MS}`.padEnd(64, "0"), title, created: day,
          lastActive: 0 };
        adopter.workspaces.push(made);
        workspace = made;
        target.store.record({ workspaceId: made.id,
          gadgetsCreated: [{ day: usageDay(day), userId: adopter.id, count: 1 }] });
      } else {
        workspace = adopter.workspaces[0];
      }
      markActive(workspace, day);
      target.store.recordActiveDay(adopter.id, usageDay(day));
      adopter.lastLogin = Math.max(adopter.lastLogin, day + 10 * 3_600_000);
      target.store.record({ workspaceId: workspace.id, blueprintUses: [{
        blueprintId, title, ...authorName && { author: authorName },
        day: usageDay(day), userId: adopter.id, kind,
      }] });
      // Adapting it: a little spend over the next few days, far less than building it.
      for (let after = 0; after < between(0, 3) && day + after * DAY_MS <= today; after++) {
        let at = day + after * DAY_MS;
        let turns = between(1, 4);
        target.store.recordActiveDay(adopter.id, usageDay(at));
        charge(workspace.id, at, adopter.id, "claude-sonnet-5-5", "chat", turns * 3, 12_000,
            turns);
      }
    }
  });

  for (let [workspaceId, byKey] of rows) {
    target.store.record({ workspaceId, usage: [...byKey.values()] });
  }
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
