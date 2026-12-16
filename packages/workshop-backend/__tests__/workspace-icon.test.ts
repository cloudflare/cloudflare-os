import { describe, expect, it } from "vitest";
import {
  parseWorkspaceCustomIcon, WORKSPACE_ICON_PROMPT_PREFIX, workspaceIconPrompt,
} from "../src/custom-icon.js";

const VALID_LOAF = `<svg viewBox="0 0 64 60">
  <g id="back">
    <path d="M8 34C8 14 20 6 32 6C44 6 56 14 56 34C56 47 49 54 32 54C15 54 8 47 8 34Z"/>
  </g>
  <g id="front">
    <path d="M10 38C10 24 20 18 32 18C44 18 54 24 54 38C54 48 48 54 32 54C16 54 10 48 10 38Z"/>
  </g>
  <g id="marks">
    <rect x="19" y="29" width="5" height="14" rx="2.5" transform="rotate(24 21.5 36)"/>
    <rect x="29.5" y="27" width="5" height="15" rx="2.5" transform="rotate(24 32 34.5)"/>
    <rect x="40" y="29" width="5" height="14" rx="2.5" transform="rotate(24 42.5 36)"/>
  </g>
</svg>`;

describe("workspaceIconPrompt", () => {
  it("opens with the documented prefix and safely truncates surrogate pairs", () => {
    const prompt = workspaceIconPrompt(`${"a".repeat(1499)}🍞SENTINEL_TAIL`);
    expect(prompt.startsWith(WORKSPACE_ICON_PROMPT_PREFIX)).toBe(true);
    expect(prompt.includes("\uD83C")).toBe(false);
    expect(prompt.includes("SENTINEL_TAIL")).toBe(false);
  });
});

describe("parseWorkspaceCustomIcon", () => {
  it("converts constrained layered SVG (including fences, transforms, and adjacent arc flags) into a fitted IconShape", () => {
    const fenced = "```svg\n" + VALID_LOAF + "\n```";
    const parsed = parseWorkspaceCustomIcon(fenced);
    expect(parsed).not.toBeNull();
    expect(parsed!.layers).toHaveLength(2);
    expect(parsed!.marks).toBeTruthy();
    expect(new TextEncoder().encode(JSON.stringify(parsed)).length).toBeLessThanOrEqual(2_048);

    // Adjacent SVG arc flags (e.g. `0110`) and harmless fill / stroke="none" are accepted.
    const withArcFlags = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 60">
      <g id="back" fill="#000" stroke="none">
        <path d="M12 30A20 20 0 0152 30A20 20 0 0112 30Z"/>
      </g>
      <g id="front" transform="translate(0 4) scale(0.8)">
        <ellipse cx="32" cy="30" rx="20" ry="16"/>
      </g>
      <g id="marks"><circle cx="32" cy="28" r="4"/></g>
    </svg>`;
    const parsedArc = parseWorkspaceCustomIcon(withArcFlags);
    expect(parsedArc).not.toBeNull();
    expect(parsedArc!.layers).toHaveLength(2);
    expect(parsedArc!.marks).toBeTruthy();

    // Polygons are converted into closed paths with softly rounded corners (repeating vertex 0 ok).
    const withPolygon = parseWorkspaceCustomIcon(
      '<svg viewBox="0 0 64 60"><g id="back"><polygon points="8,50 32,8 56,50 8,50"/></g><g id="front"><circle cx="32" cy="36" r="12"/></g></svg>',
    );
    expect(withPolygon).not.toBeNull();
    expect(withPolygon!.layers[0]).toContain("Q");

    // Overlapping rect and circle share clockwise winding (`sweep: 1`) so they union, not punch a hole.
    const overlap = parseWorkspaceCustomIcon(
      '<svg viewBox="0 0 64 60"><g id="back"><rect x="8" y="20" width="48" height="36" rx="6"/><circle cx="32" cy="20" r="14"/></g><g id="front"><rect x="16" y="28" width="32" height="20" rx="6"/></g></svg>',
    );
    expect(overlap).not.toBeNull();
    expect(overlap!.layers[0]).not.toMatch(/A[\d.]+ [\d.]+ [\d.]+ [01] 0 /);

    // Rotated skinny ellipses emit four quarter-arcs and stay cleanly inside the 32x30 box.
    const rotatedEllipse = parseWorkspaceCustomIcon(
      '<svg viewBox="0 0 64 60"><g id="back"><ellipse cx="32" cy="30" rx="5" ry="24" transform="rotate(30 32 30)"/></g><g id="front"><circle cx="32" cy="30" r="8"/></g></svg>',
    );
    expect(rotatedEllipse).not.toBeNull();

    // Disjoint opposite-wound marks in one path have zero net signed area yet both are visible.
    const oppositeWoundMarks = parseWorkspaceCustomIcon(
      '<svg viewBox="0 0 64 60"><g id="back"><rect x="8" y="8" width="48" height="44" rx="8"/></g><g id="marks"><path d="M16 22H24V30H16ZM48 22H40V30H48Z"/></g></svg>',
    );
    expect(oppositeWoundMarks).not.toBeNull();
    expect(oppositeWoundMarks!.marks).toBeTruthy();

    // Punched hole (outer clockwise + smaller inner counter-clockwise) retains real filled area.
    const punchedHole = parseWorkspaceCustomIcon(
      '<svg viewBox="0 0 64 60"><g id="back"><path d="M8 8H56V52H8ZM22 20V40H42V20Z"/></g><g id="front"><circle cx="32" cy="30" r="8"/></g></svg>',
    );
    expect(punchedHole).not.toBeNull();
  });

  it("rejects scripts, styles, forbidden elements, entities, strokes, and fill=none", () => {
    const cases = [
      '<svg viewBox="0 0 64 60"><script>alert(1)</script><g id="back"><circle cx="32" cy="30" r="20"/></g><g id="front"><circle cx="32" cy="32" r="14"/></g></svg>',
      '<svg viewBox="0 0 64 60"><style>path{fill:red}</style><g id="back"><circle cx="32" cy="30" r="20"/></g><g id="front"><circle cx="32" cy="32" r="14"/></g></svg>',
      '<svg viewBox="0 0 64 60"><g id="back"><polyline points="8,50 32,8 56,50"/></g><g id="front"><circle cx="32" cy="34" r="12"/></g></svg>',
      '<svg viewBox="0 0 64 60"><g id="back"><text x="10" y="30">HI</text></g><g id="front"><circle cx="32" cy="34" r="12"/></g></svg>',
      '<svg viewBox="0 0 64 60"><g id="back"><rect x="8" y="8" width="48" height="44" stroke="#000"/></g><g id="front"><circle cx="32" cy="30" r="10"/></g></svg>',
      '<svg viewBox="0 0 64 60"><g id="back"><rect x="8" y="8" width="48" height="44" fill="none"/></g><g id="front"><circle cx="32" cy="30" r="10"/></g></svg>',
      '<svg viewBox="0 0 64 60"><g id="back"><rect x="8" y="8" width="48" height="44" fill="url(#g)"/></g><g id="front"><circle cx="32" cy="30" r="10"/></g></svg>',
      '<svg viewBox="0 0 64 60"><g id="back"><path d="M8 8H56V52H8ZM18 18H46V42H18Z" fill-rule="evenodd"/></g><g id="front"><circle cx="32" cy="30" r="10"/></g></svg>',
      '<svg viewBox="0 0 64 60"><g id="back"><rect x="8" y="8" width="48" height="44" onload="x()"/></g><g id="front"><circle cx="32" cy="30" r="10"/></g></svg>',
      '<!DOCTYPE svg><svg viewBox="0 0 64 60"><g id="back"><circle cx="32" cy="30" r="20"/></g><g id="front"><circle cx="32" cy="32" r="14"/></g></svg>',
      '<svg viewBox="0 0 64 60"><!-- comment --><g id="back"><circle cx="32" cy="30" r="20"/></g><g id="front"><circle cx="32" cy="32" r="14"/></g></svg>',
      '<svg viewBox="0 0 64 60"><g id="back"><path d="M8 8H56V52H8Z" fill="&amp;"/></g><g id="front"><circle cx="32" cy="30" r="12"/></g></svg>',
      '<svg viewBox="0 0 64 60"><g id="back"><g id="front"><circle cx="32" cy="30" r="20"/></g></g></svg>',
      `${VALID_LOAF} trailing`,
    ];
    for (const candidate of cases) {
      expect(parseWorkspaceCustomIcon(candidate)).toBeNull();
    }
  });

  it("rejects open paths, featureless single layers, identical duplicate layers, detached marks, extreme aspect, and oversized payloads", () => {
    // Open path (no Z)
    expect(parseWorkspaceCustomIcon(
      '<svg viewBox="0 0 64 60"><g id="back"><path d="M8 8L56 52"/></g><g id="front"><circle cx="32" cy="30" r="12"/></g></svg>',
    )).toBeNull();
    // Single layer with no marks
    expect(parseWorkspaceCustomIcon(
      '<svg viewBox="0 0 64 60"><g id="back"><circle cx="32" cy="30" r="20"/></g></svg>',
    )).toBeNull();
    // Identical duplicate layers
    expect(parseWorkspaceCustomIcon(
      '<svg viewBox="0 0 64 60"><g id="back"><circle cx="32" cy="30" r="20"/></g><g id="front"><circle cx="32" cy="30" r="20"/></g></svg>',
    )).toBeNull();
    // Detached marks far from body
    expect(parseWorkspaceCustomIcon(
      '<svg viewBox="0 0 64 60"><g id="back"><circle cx="15" cy="15" r="10"/></g><g id="front"><circle cx="15" cy="17" r="6"/></g><g id="marks"><circle cx="58" cy="54" r="3"/></g></svg>',
    )).toBeNull();
    // Extreme aspect ratio
    expect(parseWorkspaceCustomIcon(
      '<svg viewBox="0 0 64 60"><g id="back"><rect x="2" y="28" width="60" height="4" rx="2"/></g><g id="front"><rect x="6" y="29" width="52" height="2" rx="1"/></g></svg>',
    )).toBeNull();
    // Zero-area collinear layers
    expect(parseWorkspaceCustomIcon(
      '<svg viewBox="0 0 64 60"><g id="back"><path d="M8 8L56 52Z"/></g><g id="front"><path d="M8 52L56 8Z"/></g></svg>',
    )).toBeNull();
    // Coincident opposite-winding outlines cancel to zero filled area under nonzero fill rule
    expect(parseWorkspaceCustomIcon(
      '<svg viewBox="0 0 64 60">' +
      '<g id="back"><path d="M8 8H56V52H8ZM8 8V52H56V8Z"/></g>' +
      '<g id="front"><path d="M16 16H48V44H16ZM16 16V44H48V16Z"/></g>' +
      '</svg>',
    )).toBeNull();
    // Single-arc circle whose quantized endpoints coincide (draws nothing in SVG)
    expect(parseWorkspaceCustomIcon(
      '<svg viewBox="0 0 64 60"><g id="back"><path d="M32 10A20 20 0 1 1 31.99 10Z"/></g><g id="front"><circle cx="32" cy="30" r="10"/></g></svg>',
    )).toBeNull();
    // Quantized micro-arc whose SVG F.6.5 scaled radii blow outside the 32x30 box
    expect(parseWorkspaceCustomIcon(
      '<svg viewBox="0 0 64 60"><g id="back"><rect x="0" y="0" width="48" height="48"/></g><g id="front"><path d="M24 23.45A1 .024 0 0 1 24 24.55Z"/></g></svg>',
    )).toBeNull();
    // Unbounded arc radii
    expect(parseWorkspaceCustomIcon(
      '<svg viewBox="0 0 64 60"><g id="back"><path d="M10 10A1e25 1e25 0 0 1 54 50L10 50Z"/></g><g id="front"><circle cx="32" cy="30" r="10"/></g></svg>',
    )).toBeNull();
    // Oversized raw input
    expect(parseWorkspaceCustomIcon(`${VALID_LOAF}${" ".repeat(8_200)}`)).toBeNull();
  });
});

