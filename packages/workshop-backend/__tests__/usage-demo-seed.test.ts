import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { UsageDurableObject } from "../src/usage.js";
import { seedUsageDemo } from "../src/usage-demo-seed.js";
import { UsageStore, type DirectoryCounts, type DirectoryPerson } from "../src/usage-store.js";
import "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USAGE: DurableObjectNamespace<UsageDurableObject>;
  }
}

// Dev only, with usage-demo-seed.ts.
// Seeds a fresh store, and reads back what the Usage pages show of it with the people the seed
// lists in the directory.
function seeded<T>(now: number, read: (store: UsageStore, directory: {
  people: DirectoryPerson[]; counts: DirectoryCounts;
}) => T): Promise<T> {
  const stub = env.TEST_USAGE.getByName(`seed-${crypto.randomUUID()}`);
  return runInDurableObject(stub, (_instance, state) => {
    let store = new UsageStore(state.storage.sql);
    let people: DirectoryPerson[] = [];
    let workspaces = 0;
    seedUsageDemo({
      syncUser: (record, _rev, activity) => void people.push({
        id: record.id, name: record.name,
        ...activity?.created && { created: activity.created.getTime() },
      }),
      syncWorkspace: () => void workspaces++,
      store, sql: state.storage.sql,
    }, now);
    let none = { value: 0, previous: 0 };
    return read(store, { people, counts: {
      users: people.length, workspaces, workspacesCreated: none,
    } });
  });
}

function seededReads(now: number) {
  return seeded(now, (store, { people, counts }) => {
    // When it was read and when it was written are the figures that should differ.
    let { updatedAt: _, dataThrough: __, ...overview } = store.overview(90, now, counts, people);
    return JSON.stringify([overview,
      store.people({ days: 90, sort: "spend", direction: "desc", offset: 0, limit: 200 }, now,
          people),
      store.blueprints(90, now), store.connections(90, now),
      store.gadgets({ days: 90, sort: "usersBesidesOwner", direction: "desc", query: "",
        offset: 0, limit: 200 }, now),
      store.workspaces({ days: 90, sort: "spend", direction: "desc", query: "", offset: 0,
        limit: 200 }, now)]);
  });
}

describe("seedUsageDemo", () => {
  it("writes the same history every time, whenever on the day it runs", async () => {
    const day = Date.UTC(2026, 11, 12);
    expect(await seededReads(day + 3_600_000)).toBe(await seededReads(day + 20 * 3_600_000));
  });

  it("writes a plausible quarter of usage", async () => {
    const now = Date.UTC(2026, 11, 12, 12);
    let { overview, people, blueprints, connections, gadgets, detail } =
      await seeded(now, (store, directory) => ({
        overview: store.overview(30, now, directory.counts, directory.people),
        people: store.people({ days: 30, sort: "spend", direction: "desc", offset: 0, limit: 50 },
            now, directory.people),
        blueprints: store.blueprints(30, now),
        connections: store.connections(30, now),
        gadgets: store.gadgets({ days: 30, sort: "usersBesidesOwner", direction: "desc",
          query: "", offset: 0, limit: 200 }, now),
        // The person most spent on, as getUsagePerson() reads them.
        detail: store.person(directory.people.find(person => person.id === store.people(
          { days: 30, sort: "spend", direction: "desc", offset: 0, limit: 1 }, now,
          directory.people).people[0].id)!, 30, now, false),
      }));
    expect(overview.people.total).toBe(40);
    expect(overview.trackingSince).toBe("2026-09-14");
    expect(overview.people.active.value).toBeLessThan(40);
    expect(overview.people.builders.value).toBeLessThan(overview.people.active.value);
    expect(overview.spend.total.value).toBeGreaterThan(overview.spend.total.previous);
    expect(overview.spend.byModel.length).toBeGreaterThan(5);
    expect(overview.blueprints.instantiations.value).toBeGreaterThan(0);
    expect(overview.blueprints.created.value + overview.blueprints.created.previous)
        .toBeGreaterThan(0);
    // Every blueprint copy but an applied one makes a gadget, besides those people build.
    expect(overview.gadgets.created.value).toBeGreaterThan(
        overview.blueprints.instantiations.value);
    expect(overview.gadgets.total).toBeGreaterThan(overview.gadgets.created.value);
    expect(overview.gadgets.used.value).toBeGreaterThan(overview.gadgets.usedByOthers.value);
    expect(overview.gadgets.usedByOthers.value).toBeGreaterThan(0);
    expect(overview.gadgets.users.value).toBeLessThanOrEqual(overview.people.active.value);
    // A few heavy spenders, and people who spent cents.
    expect(people.people[0].spend).toBeGreaterThan(50);
    expect(blueprints.length).toBeGreaterThan(8);
    // Nobody spends noticeably without turns of their own, and spend always has a workspace.
    for (let person of people.people) {
      if (person.spend > 0) expect(person.workspaces, person.id).toBeGreaterThan(0);
      if (person.turns === 0) expect(person.spend, person.id).toBeLessThan(1);
    }
    // Chat calls connections most; automations and gadgets a fair share, spawned agents less.
    expect(connections.length).toBeGreaterThan(6);
    let bySource = Object.fromEntries(["chat", "agent", "automation", "gadget"].map(source =>
      [source, connections.reduce((sum, vendor) =>
        sum + vendor.bySource.find(entry => entry.source === source)!.calls, 0)]));
    expect(bySource.chat).toBeGreaterThan(bySource.automation);
    expect(bySource.automation).toBeGreaterThan(bySource.agent);
    expect(bySource.gadget).toBeGreaterThan(bySource.agent);
    expect(connections[0].topResourceTypes.length).toBeGreaterThan(0);
    expect(overview.byDay.at(-2)!.connectionCalls).toBeGreaterThan(0);
    let yesterday = overview.byDay.at(-2)!;
    expect(yesterday.connectionCallsBySource.reduce((sum, entry) => sum + entry.calls, 0))
        .toBe(yesterday.connectionCalls);
    expect(overview.gadgets.runs.value).toBeGreaterThan(0);
    // Some only chat; a few build what others open; most come weekly or more.
    let { tiers } = overview.people;
    expect(overview.people.chattedOnly.value).toBeGreaterThan(0);
    expect(overview.people.reachBuilders.value).toBeGreaterThan(0);
    expect(tiers.new + tiers.frequent + tiers.weekly + tiers.occasional + tiers.inactive)
        .toBe(40);
    // Some joined in the last 28 days.
    expect(tiers.new).toBeGreaterThan(0);
    expect(tiers.frequent).toBeGreaterThan(0);
    expect(tiers.weekly).toBeGreaterThan(0);
    let { active, builders, chattedOnly, gadgetsOnly, signedInOnly } = overview.people;
    expect(builders.value + chattedOnly.value + gadgetsOnly.value + signedInOnly.value)
        .toBe(active.value);
    // Some active this month were not this week.
    expect(overview.people.weeklyActive).toBeLessThan(overview.people.monthlyActive);
    expect(tiers.new + tiers.frequent + tiers.weekly + tiers.occasional)
        .toBe(overview.people.total - tiers.inactive);
    expect(overview.people.engaged.value).toBe(tiers.frequent + tiers.weekly);
    // Last active and days active agree: no one active in the window without a day of it.
    for (let person of people.people) {
      let recent = person.lastActive !== undefined && person.lastActive >= overview.from;
      expect(person.activeDays > 0, person.id).toBe(recent);
    }
    expect(overview.people.droppedOff).toBeGreaterThan(0);
    // Spawned agents spend, apart from automations; connections take actions as well as read.
    let spend = Object.fromEntries(overview.spend.byPurpose.map(row => [row.purpose, row.cost]));
    expect(spend.agent).toBeGreaterThan(0);
    expect(spend.automation).toBeGreaterThan(0);
    expect(overview.connections.actionsTaken.value).toBeGreaterThan(0);
    expect(overview.connections.actionsTaken.value).toBeLessThan(overview.connections.calls.value);
    // A handful of gadgets others use widely; most only their owner's.
    expect(gadgets.total).toBe(overview.gadgets.total);
    expect(gadgets.gadgets[0].usersBesidesOwner).toBeGreaterThan(3);
    let ownersOnly = gadgets.gadgets.filter(gadget => gadget.usersBesidesOwner === 0).length;
    expect(ownersOnly).toBeGreaterThan(gadgets.gadgets.length / 2);
    expect(gadgets.gadgets.some(gadget => gadget.runs > 0 && gadget.services.length > 0))
        .toBe(true);
    expect(people.people.some(person => person.peopleReached > 0)).toBe(true);
    // People's gadgets built, with those whose maker is not known, are the gadgets made.
    expect(people.people.reduce((sum, person) => sum + person.gadgetsBuilt, 0) +
        overview.gadgets.createdWithoutMaker).toBe(overview.gadgets.created.value);
    expect(gadgets.gadgets.some(gadget => gadget.maker && gadget.maker.id !== gadget.owner?.id))
        .toBe(true);
    expect(people.people.some(person => person.blueprintCopies > 0)).toBe(true);
    // A person with spend has it broken down by source, model and workspace, and their calls by
    // vendor, each adding up to their row.
    let sum = (values: number[]) => Math.round(values.reduce((a, b) => a + b, 0) * 100) / 100;
    let spent = Math.round(detail.person.spend * 100) / 100;
    expect(spent).toBeGreaterThan(0);
    expect(sum(detail.spendBySource.map(entry => entry.cost))).toBe(spent);
    expect(sum(detail.spendByModel.map(entry => entry.cost))).toBe(spent);
    expect(sum(detail.workspaces.map(entry => entry.cost))).toBe(spent);
    expect(sum(detail.byDay.map(day => day.spend))).toBe(spent);
    expect(detail.connections.length).toBeGreaterThan(0);
    expect(detail.byDay.filter(day => day.active)).toHaveLength(detail.person.activeDays);
    // Gadgets have titles of their own, none their workspace's, each used by a few people at most
    // (some 300 gadgets share 130 titles); some are shared, some by a link.
    let uses = new Map<string, number>();
    for (let gadget of gadgets.gadgets) uses.set(gadget.title, (uses.get(gadget.title) ?? 0) + 1);
    expect(Math.max(...uses.values())).toBeLessThanOrEqual(3);
    expect(gadgets.gadgets.some(gadget => gadget.title === gadget.workspaceTitle)).toBe(false);
    expect(new Set(gadgets.gadgets.map(gadget => gadget.sharing)))
        .toEqual(new Set(["private", "shared", "link"]));
  });

  it("gives workspaces members, turns and some left dormant", async () => {
    const now = Date.UTC(2026, 11, 12, 12);
    let read = await seeded(now, store => {
      let page = (filter?: "shared" | "dormant") => store.workspaces({ days: 30, sort: "spend",
        direction: "desc", query: "", offset: 0, limit: 200, ...filter && { filter } }, now);
      return { all: page(), shared: page("shared"), dormant: page("dormant") };
    });
    expect(read.all.workspaces[0]!.spend.value).toBeGreaterThan(0);
    expect(read.all.workspaces.some(workspace => workspace.turns > 0)).toBe(true);
    expect(read.all.workspaces.every(workspace => workspace.created !== undefined)).toBe(true);
    expect(read.shared.total).toBeGreaterThan(0);
    expect(read.shared.workspaces.some(workspace => workspace.members > 1)).toBe(true);
    expect(read.dormant.total).toBeGreaterThan(0);
    expect(read.dormant.total).toBeLessThan(read.all.total);
  });

  it("gives every drill-down something to show", async () => {
    const now = Date.UTC(2026, 11, 12, 12);
    let { gadget, connection, blueprint, figures, lists } = await seeded(now, (store, directory) => {
      let page = store.gadgets({ days: 30, sort: "usersBesidesOwner", direction: "desc",
        query: "", offset: 0, limit: 200 }, now);
      let calling = page.gadgets.find(row => row.services.length > 0)!;
      return {
        gadget: store.gadget(calling.ref, 30, now),
        connection: store.connection(store.connections(30, now)[0].vendorId, 30, now),
        blueprint: store.blueprint(store.blueprints(30, now)[0].ref, 30, now),
        figures: store.overview(30, now, directory.counts, directory.people),
        lists: Object.fromEntries((["madeInWindow", "used", "usedByOthers", "runsNotOpened"] as
            const).map(filter => [filter, store.gadgets({ days: 30, sort: "runs",
          direction: "desc", query: "", offset: 0, limit: 1, filter }, now).total])),
      };
    });
    expect(gadget.connections.length).toBeGreaterThan(0);
    expect(gadget.byDay.reduce((sum, day) => sum + day.opens, 0)).toBe(gadget.gadget.opens);
    expect(connection.topPeople.length).toBeGreaterThan(1);
    expect(connection.topGadgets.length).toBeGreaterThan(0);
    for (let day of connection.byDay) {
      expect(day.bySource.reduce((sum, entry) => sum + entry.calls, 0)).toBe(day.calls);
    }
    expect(blueprint.adopters.length).toBe(blueprint.blueprint.adopters);
    // Each overview figure's list is as long as it.
    expect(lists).toMatchObject({ madeInWindow: figures.gadgets.created.value,
      used: figures.gadgets.used.value, usedByOthers: figures.gadgets.usedByOthers.value });
    expect(lists.runsNotOpened).toBeGreaterThan(0);
    expect(blueprint.copies.reduce((sum, copy) => sum + copy.count, 0))
        .toBe(blueprint.blueprint.instantiations.value);
  });
});
