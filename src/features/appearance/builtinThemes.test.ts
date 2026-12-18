import { describe, expect, it } from "vitest";
import { BUILTIN_THEMES, baseTokens, builtinTheme } from "./builtinThemes";
import { colorDistance, composite, contrastRatio, mixOklab, parseColor, type Rgba } from "./color";
import { readIndexCss, resolveVars, themeDecls, topLevelRules, type ThemeCss } from "./cssTokens";
import { THEME_TOKEN_NAMES, THEME_TOKENS, tokenVar, type ThemeToken } from "./tokens";

const rules = topLevelRules(readIndexCss());

describe("token list", () => {
  it("has no duplicates and a CSS variable per token", () => {
    expect(new Set(THEME_TOKEN_NAMES).size).toBe(THEME_TOKENS.length);
    expect(tokenVar("syn-string-double")).toBe("--syn-string-double");
  });

  it("is complete in every built-in theme, with valid colours", () => {
    for (const theme of BUILTIN_THEMES) {
      expect(Object.keys(theme.tokens).sort(), theme.id).toEqual([...THEME_TOKEN_NAMES].sort());
      for (const name of THEME_TOKEN_NAMES)
        expect(parseColor(theme.tokens[name]), `${theme.id}.${name}`).not.toBeNull();
    }
  });

  it("looks themes up by id and gives custom themes the Light / Dark fallback", () => {
    expect(builtinTheme("solarized-dark")?.base).toBe("dark");
    expect(builtinTheme("nope")).toBeUndefined();
    expect(baseTokens("light")).toBe(builtinTheme("light")?.tokens);
    expect(baseTokens("dark")).toBe(builtinTheme("dark")?.tokens);
  });
});

describe("index.css declares the built-in themes", () => {
  it.each(BUILTIN_THEMES.map((t) => [t.id] as const))("%s matches builtinThemes.ts", (id) => {
    const decls = themeDecls(rules, id as ThemeCss);
    const theme = builtinTheme(id)!;
    for (const name of THEME_TOKEN_NAMES) {
      const raw = decls[tokenVar(name)];
      expect(raw, `${id}: ${tokenVar(name)} is not declared`).toBeDefined();
      // Tints that follow the connection's accent colour are declared with color-mix(); the data
      // value is their rendering for the default accent.
      if (raw!.includes("color-mix")) continue;
      const css = parseColor(resolveVars(raw!, decls));
      const data = parseColor(theme.tokens[name]);
      expect(css, `${id}: ${tokenVar(name)} = ${raw}`).not.toBeNull();
      expect(colorDistance(css!, data!), `${id}: ${name}`).toBeLessThan(0.5);
      expect(css!.a, `${id}: ${name} alpha`).toBeCloseTo(data!.a, 2);
    }
  });

  it("keeps the old change-marker names working as aliases of the new tokens", () => {
    const root = rules.get(":root")!;
    expect(root["--changed"]).toBe("var(--change-modified)");
    expect(root["--inserted"]).toBe("var(--change-new)");
    expect(root["--deleted"]).toBe("var(--change-deleted)");
  });

  it("lets a connection's own colour win over a theme's accent", () => {
    for (const id of ["solarized-light", "solarized-dark"]) {
      const plain = rules.get(`:root[data-theme-name="${id}"]`)!;
      const accent = rules.get(`:root[data-theme-name="${id}"]:not([data-accent])`)!;
      expect(plain["--brand"]).toBeUndefined();
      expect(plain["--primary-foreground"]).toBeUndefined();
      expect(accent["--brand"]).toBeDefined();
      expect(accent["--primary-foreground"]).toBeDefined();
    }
  });

  it("keeps connection button labels at WCAG AA contrast (4.5:1)", () => {
    const root = rules.get(":root")!;
    const issues: string[] = [];
    const darkText = parseColor("#000000")!;
    const lightText = parseColor("#ffffff")!;
    for (const name of ["red", "orange", "yellow", "green", "teal", "blue", "purple", "gray"]) {
      const accent = rules.get(`:root[data-accent="${name}"]`)!;
      const brand = parseColor(accent["--brand"]!);
      const foreground = parseColor(
        accent["--primary-foreground"] ?? root["--primary-foreground"]!,
      );
      const ratio = contrastRatio(foreground!, brand!);
      const best = Math.max(contrastRatio(darkText, brand!), contrastRatio(lightText, brand!));
      if (ratio < 4.5)
        issues.push(`${name}: current ${ratio.toFixed(2)}:1, best ${best.toFixed(2)}:1`);
    }
    expect(issues, "Text on connection accent presets").toEqual([]);
  });

  it("keeps connection accent text readable on built-in theme surfaces (4.5:1)", () => {
    const root = rules.get(":root")!;
    const dark = rules.get(".dark")!;
    expect(root["--brand-foreground"]).toBe(
      "color-mix(in oklab, var(--foreground) 80%, var(--brand) 20%)",
    );
    expect(root["--brand-soft"]).toBe("color-mix(in oklab, var(--brand) 12%, transparent)");
    expect(dark["--brand-soft"]).toBe("color-mix(in oklab, var(--brand) 18%, transparent)");
    const issues: string[] = [];
    const brandSoftSurfaces = [
      "background",
      "surface",
      "surface-2",
      "sidebar",
      "row-hover",
    ] as const;
    for (const name of ["red", "orange", "yellow", "green", "teal", "blue", "purple", "gray"]) {
      const accent = rules.get(`:root[data-accent="${name}"]`)!;
      const brand = parseColor(accent["--brand"]!);
      for (const theme of BUILTIN_THEMES) {
        const text = mixOklab(brand!, parseColor(theme.tokens.foreground)!, 0.2);
        for (const surface of [
          "background",
          "surface",
          "surface-2",
          "sidebar",
          "row-hover",
          "accent",
        ] as const) {
          const background = parseColor(theme.tokens[surface]);
          const ratio = contrastRatio(text, background!);
          if (ratio < 4.5) issues.push(`${name} on ${theme.id} ${surface}: ${ratio.toFixed(2)}:1`);
          if ((brandSoftSurfaces as readonly string[]).includes(surface)) {
            const tint = theme.base === "dark" ? 0.18 : 0.12;
            const softBackground = composite({ ...brand!, a: tint }, background!);
            const softRatio = contrastRatio(text, softBackground);
            if (softRatio < 4.5)
              issues.push(
                `${name} on ${theme.id} ${surface} with brand-soft: ${softRatio.toFixed(2)}:1`,
              );
          }
        }
      }
    }
    expect(issues, "Connection accent text contrast on theme surfaces").toEqual([]);
  });
});

// --- accessibility -------------------------------------------------------------

const AA = 4.5;
const rgba = (theme: ReturnType<typeof builtinTheme>, name: ThemeToken): Rgba =>
  parseColor(theme!.tokens[name])!;
const opaque = (c: Rgba): Rgba => ({ ...c, a: 1 });

/** The row backgrounds a cell can sit on: plain, zebra-striped, hovered. */
function rowBackgrounds(theme: ReturnType<typeof builtinTheme>): Record<string, Rgba> {
  const surface = opaque(rgba(theme, "surface"));
  const fg = rgba(theme, "foreground");
  return {
    surface,
    zebra: composite({ ...fg, a: 0.025 }, surface),
    hover: opaque(rgba(theme, "row-hover")),
  };
}

describe.each(BUILTIN_THEMES)("$label meets WCAG AA", (theme) => {
  it("text on success fills (4.5:1)", () => {
    expect(
      contrastRatio(rgba(theme, "success-foreground"), opaque(rgba(theme, "success"))),
    ).toBeGreaterThanOrEqual(AA);
  });

  it("body text on every surface (4.5:1)", () => {
    const fg = rgba(theme, "foreground");
    for (const name of [
      "background",
      "surface",
      "surface-2",
      "sidebar",
      "row-hover",
      "accent",
    ] as const)
      expect(
        contrastRatio(fg, opaque(rgba(theme, name))),
        `text on ${name}`,
      ).toBeGreaterThanOrEqual(AA);
    for (const [name, bg] of Object.entries(rowBackgrounds(theme)))
      expect(contrastRatio(fg, bg), `text on ${name} row`).toBeGreaterThanOrEqual(AA);
  });

  it("secondary text on the window, content and sidebar (4.5:1)", () => {
    const muted = rgba(theme, "muted-foreground");
    for (const name of ["background", "surface", "sidebar"] as const)
      expect(
        contrastRatio(muted, opaque(rgba(theme, name))),
        `secondary text on ${name}`,
      ).toBeGreaterThanOrEqual(AA);
  });

  it("NULL and DEFAULT placeholders stay readable on data surfaces (4.5:1)", () => {
    const placeholder = rgba(theme, "null");
    const surfaces = {
      background: opaque(rgba(theme, "background")),
      surface: opaque(rgba(theme, "surface")),
      "surface-2": opaque(rgba(theme, "surface-2")),
      sidebar: opaque(rgba(theme, "sidebar")),
      "row-hover": opaque(rgba(theme, "row-hover")),
      accent: opaque(rgba(theme, "accent")),
      ...rowBackgrounds(theme),
    };
    for (const [name, background] of Object.entries(surfaces))
      expect(
        contrastRatio(placeholder, background),
        `NULL / DEFAULT on ${name}`,
      ).toBeGreaterThanOrEqual(AA);
  });

  it("NULL and DEFAULT placeholders stay readable over changed values and rows", () => {
    const placeholder = opaque(rgba(theme, "null"));
    const issues: string[] = [];
    for (const [rowName, row] of Object.entries(rowBackgrounds(theme))) {
      for (const marker of ["change-new", "change-modified"] as const) {
        const background = composite(rgba(theme, marker), row);
        const ratio = contrastRatio(placeholder, background);
        if (ratio < AA) issues.push(`${marker} over ${rowName}: ${ratio.toFixed(2)}:1`);
      }

      // Deleted cells fade as a whole to 70%; their text is intentionally de-emphasised.
      const deleted = composite(rgba(theme, "change-deleted"), row);
      const fadedText = composite({ ...placeholder, a: 0.7 }, row);
      const fadedBackground = composite({ ...deleted, a: 0.7 }, row);
      const ratio = contrastRatio(fadedText, fadedBackground);
      if (ratio < 3) issues.push(`faded change-deleted over ${rowName}: ${ratio.toFixed(2)}:1`);
    }
    expect(issues, "NULL / DEFAULT contrast on changed cells").toEqual([]);
  });

  it("text on each change marker, over every row background (4.5:1)", () => {
    const fg = opaque(rgba(theme, "foreground"));
    for (const [rowName, row] of Object.entries(rowBackgrounds(theme))) {
      for (const marker of ["change-new", "change-modified", "change-deleted"] as const) {
        const bg = composite(rgba(theme, marker), row);
        expect(contrastRatio(fg, bg), `${marker} on ${rowName}`).toBeGreaterThanOrEqual(AA);
      }
    }
  });

  it("text in a soft deleted row, which the grid draws at 70% opacity (3:1: it is de-emphasised)", () => {
    const fg = opaque(rgba(theme, "foreground"));
    for (const [rowName, row] of Object.entries(rowBackgrounds(theme))) {
      const bg = composite(rgba(theme, "change-deleted"), row);
      const faded = (c: Rgba) => composite({ ...c, a: 0.7 }, row);
      expect(contrastRatio(faded(fg), faded(bg)), `deleted on ${rowName}`).toBeGreaterThanOrEqual(
        3,
      );
    }
  });

  it("change markers stand out from the row and from each other", () => {
    const { surface } = rowBackgrounds(theme);
    const shown = (["change-new", "change-modified", "change-deleted"] as const).map((m) =>
      composite(rgba(theme, m), surface!),
    );
    for (const c of shown) expect(colorDistance(c, surface!)).toBeGreaterThanOrEqual(2.5);
    for (let i = 0; i < shown.length; i++)
      for (let j = i + 1; j < shown.length; j++)
        expect(colorDistance(shown[i]!, shown[j]!)).toBeGreaterThanOrEqual(3);
  });

  it("text on the accent colour (3:1: it labels buttons)", () => {
    expect(
      contrastRatio(rgba(theme, "primary-foreground"), opaque(rgba(theme, "brand"))),
    ).toBeGreaterThanOrEqual(3);
  });

  it("SQL syntax colours on the editor background (3:1)", () => {
    const surface = opaque(rgba(theme, "surface"));
    for (const name of [
      "syn-comment",
      "syn-number",
      "syn-string",
      "syn-string-double",
      "syn-string-backtick",
      "syn-string-bracket",
      "syn-keyword",
      "syn-error",
      "syn-other",
    ] as const)
      expect(contrastRatio(rgba(theme, name), surface), name).toBeGreaterThanOrEqual(3);
  });

  it("the date colour reads like body text (4.5:1)", () => {
    expect(
      contrastRatio(rgba(theme, "grid-date"), opaque(rgba(theme, "surface"))),
    ).toBeGreaterThanOrEqual(AA);
  });
});
