/** Prints Forge's types as TypeScript declarations that import nothing, each model once. */

import type { Field, Model, Type } from "@cloudflare/forge/plugin";

/** A request leaves out what only the provider sets, so a model with such a field has two forms. */
export type Side = "request" | "response";

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
export const key = (name: string): string => IDENTIFIER.test(name) ? name : JSON.stringify(name);

const FILLER = new Set(("a an the of for to in on at by with from this that these those it its is are be was which"
  + " and or if when id ids identifier unique value name url").split(" "));
const LIMITS = /\b(defaults?|max(imum)?|min(imum)?|at (most|least)|up to|limit(s|ed)?|required?|must|cannot|note)\b/i;
const words = (text: string): string[] =>
  text.replaceAll(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map(word => word.replace(/s$/, ""));

/** Before the description of a field that only a request has: Forge's own fields cannot say so. For private use too. */
export const ONLY_SENT = "\uE002";
const onlySent = (field: Field): boolean => field.description.startsWith(ONLY_SENT);

/** Around what the author of a gatekeeper wrote in an overlay. For private use, so no API's text holds one. */
export const WRITTEN = ["\uE000", "\uE001"] as const;
const written = new RegExp(`${WRITTEN[0]}([^${WRITTEN[1]}]*)${WRITTEN[1]}`, "g");

/**
 * What the author of the gatekeeper wrote, whole, and of the rest the first sentence of `text`, and any to `keep`, such as how a value is limited, as a comment. An agent pays
 * for every word it is given, so one that tells less than two words more than `name` does is left out.
 */
export function doc(text: string, indent = "", name = "", keep = LIMITS): string {
  text = text.replaceAll(ONLY_SENT, "");
  const pieces = text.split(written);
  if (pieces.length > 1) {
    // Every second one is the author's.
    const kept = pieces.map((piece, i) => i % 2 === 1 ? piece.replaceAll(/\s+/g, " ").trim().replaceAll("*/", "*\\/")
      : doc(piece, "", name, keep).slice(4, -4));
    return `${indent}/** ${kept.filter(Boolean).join(" ")} */\n`;
  }
  const known = new Set(words(name));
  if (name !== "" && words(text).filter(word => !FILLER.has(word) && !known.has(word)).length < 2) return "";
  const plain = text.replaceAll(/<[^>]*>|^\s*>/gm, "").replaceAll(/\[!\w+\]/g, "Note:").replaceAll(/\[([^\]]*)\]\([^)]*\)/g, "$1").replaceAll(/\s+/g, " ").trim();
  const cut = (sentence: string): string => sentence.length > 160 ? `${sentence.slice(0, 157).replace(/\s+\S*$/, "")}...` : sentence;
  const [first = "", ...rest] = plain.split(/(?<=[.!?])\s+/);
  const short = [first, ...rest.filter(sentence => keep.test(sentence)).slice(0, 2)].map(cut).join(" ");
  return short === "" ? "" : `${indent}/** ${short.replaceAll("*/", "*\\/")} */\n`;
}

export class Types {
  readonly #names = new Map<Model, string>();
  readonly #taken: Set<string>;
  readonly #hidden: boolean;
  /** Declarations by name. One is entered before it is printed, since a model can hold itself. */
  readonly #declared = new Map<string, string>();

  /** `hidden` marks the fields the gate hides, for whoever reads what the gate answers. */
  constructor({ taken = [], hidden }: { taken?: Iterable<string>; hidden: boolean }) {
    this.#taken = new Set(taken);
    this.#hidden = hidden;
  }

  print(type: Type, side: Side, indent = ""): string {
    switch (type.kind) {
      case "scalar":
        if (["unknown", "null", "boolean", "number"].includes(type.scalar)) return type.scalar;
        return "string";
      case "enum": return type.values.map(value => JSON.stringify(value)).join(" | ");
      case "array": {
        const item = this.print(type.elem, side, indent);
        const { elem } = type;
        // An object with fields beside those of any name is written as two types joined.
        const joined = (["union", "intersection", "enum"].includes(elem.kind) && /[|&]/.test(item))
          || (elem.kind === "object" && elem.extra !== undefined && !item.startsWith("Record<"));
        return joined ? `(${item})[]` : `${item}[]`;
      }
      case "union": return [...new Set(type.members.map(member => this.print(member, side, indent)))].join(" | ");
      case "intersection": return type.members.map(member => {
        const part = this.print(member, side, indent);
        return ["union", "enum"].includes(member.kind) && part.includes("|") ? `(${part})` : part;
      }).join(" & ");
      case "model": return this.#model(type.model, side);
      case "object": {
        const fields = this.fields(type.fields, side, `${indent}  `);
        const object = `{\n${fields}${indent}}`;
        if (type.extra === undefined) return fields === "" ? "{}" : object;
        // An index covers the named fields as well, so it has to allow what they hold.
        const held = [...new Set([type.extra, ...type.fields.filter(field => side === "response" || !field.readOnly).map(field => field.type)]
          .map(one => this.print(one, side, indent)))];
        const known = held.length === 1 || !held.some(one => /[{&]/.test(one));
        // A key can be any name, so also one that the gate hides by.
        if (known && this.#hidden && side === "response" && !held.includes("unknown")) held.push('"[hidden]"');
        const extra = `Record<string, ${known ? held.join(" | ") : "unknown"}>`;
        return fields === "" ? extra : `${object} & ${extra}`;
      }
    }
  }

  /** `given` names those that may be left out although the API requires them. */
  fields(fields: readonly Field[], side: Side, indent: string, given: object = {}): string {
    return fields.filter(field => side === "response" || !field.readOnly).map(field => {
      const type = this.print(field.type, side, indent);
      const hidden = this.#hidden && side === "response" && field.sensitive ? ' | "[hidden]"' : "";
      return `${doc(field.description, indent, field.wireName)}${indent}${key(field.wireName)}${field.required && !Object.hasOwn(given, field.wireName) && !(side === "response" && onlySent(field)) ? "" : "?"}: ${type}${hidden};\n`;
    }).join("");
  }

  /** Every model printed so far, and what those refer to. */
  declarations(): string {
    return [...this.#declared.values()].join("\n");
  }

  #model(model: Model, side: Side): string {
    const name = this.#name(model) + (side === "request" && this.#differs(model.type) ? "Input" : "");
    if (!this.#declared.has(name)) {
      this.#declared.set(name, "");
      this.#declared.set(name, `${doc(model.description, "", name)}export type ${name} = ${this.print(model.type, side)};\n`);
    }
    return name;
  }

  #name(model: Model): string {
    const known = this.#names.get(model);
    if (known !== undefined) return known;
    const base = model.name.pascal();
    let name = base;
    // `Input` is kept free too, for the form a request sends.
    for (let n = 2; this.#taken.has(name) || this.#taken.has(`${name}Input`); n++) name = `${base}${n}`;
    this.#taken.add(name).add(`${name}Input`);
    this.#names.set(model, name);
    return name;
  }

  #differs(type: Type, seen = new Set<Model>()): boolean {
    switch (type.kind) {
      case "array": return this.#differs(type.elem, seen);
      case "union": case "intersection": return type.members.some(member => this.#differs(member, seen));
      case "object": return type.fields.some(field =>
        field.readOnly || (field.required && onlySent(field)) || (this.#hidden && field.sensitive) || this.#differs(field.type, seen))
        || (type.extra !== undefined && (this.#hidden || this.#differs(type.extra, seen)));
      case "model": {
        if (seen.has(type.model)) return false;
        seen.add(type.model);
        return this.#differs(type.model.type, seen);
      }
      default: return false;
    }
  }
}
