import { afterEach, describe, expect, it } from "vitest";

import { languageFor, localeFor, setLanguage, t } from "./i18n";
import { readParams } from "./params";
import { applyTheme, schemeFor } from "./theme";

afterEach(() => {
    setLanguage("en");
});

describe("theme", () => {
    it.each([
        ["light", "light"],
        ["dark", "dark"],
        ["light-high-contrast", "light"],
        ["legacy-dark", "dark"],
        ["custom-Nord Dark", null],
        ["", null],
        [null, null],
    ])("maps Element theme %j to %j", (name, expected) => {
        expect(schemeFor(name)).toBe(expected);
    });

    it("sets and clears data-theme on the root element", () => {
        applyTheme("dark");
        expect(document.documentElement.dataset.theme).toBe("dark");
        applyTheme("custom-x");
        expect(document.documentElement.dataset.theme).toBeUndefined();
    });
});

describe("language", () => {
    it.each([
        ["de", "de"],
        ["de-DE", "de"],
        ["de_DE", "de"],
        ["en-GB", "en"],
        ["fr", "en"],
        [null, "en"],
    ])("picks %j → %j", (tag, expected) => {
        expect(languageFor(tag)).toBe(expected);
    });

    it("normalizes locales and rejects invalid ones", () => {
        expect(localeFor("en_GB")).toBe("en-GB");
        expect(localeFor("not a locale!")).toBeUndefined();
        expect(localeFor(null)).toBeUndefined();
    });

    it("switches the strings", () => {
        setLanguage("de-DE");
        expect(t.refresh).toBe("Aktualisieren");
        expect(t.reactionCount(1)).toBe("1 Reaktion");
        setLanguage("en");
        expect(t.reactionCount(2)).toBe("2 reactions");
    });
});

describe("readParams", () => {
    it("reads the values Element fills in", () => {
        expect(
            readParams("?widgetId=w1&parentUrl=vector%3A%2F%2Fvector%2Fwebapp%2F&roomId=%21r%3Aexample.org&theme=dark&lang=de"),
        ).toEqual({ widgetId: "w1", parentUrl: "vector://vector/webapp/", roomId: "!r:example.org", theme: "dark", lang: "de" });
    });

    it("treats templates Element left unfilled as missing", () => {
        const params = readParams("?widgetId=w1&roomId=$matrix_room_id&theme=$org.matrix.msc2873.client_theme");
        expect(params).toMatchObject({ widgetId: "w1", roomId: null, theme: null, lang: null });
    });
});

