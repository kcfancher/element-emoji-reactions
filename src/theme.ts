export type Scheme = "light" | "dark";

/**
 * Maps an Element theme name (such as "light", "dark", "light-high-contrast", or "legacy-dark")
 * to light or dark. Custom themes ("custom-…") do not indicate a scheme, so they return null and
 * fall back to the OS preference.
 */
export function schemeFor(name: string | null | undefined): Scheme | null {
    if (!name || name.startsWith("custom-")) return null;
    if (name.includes("dark")) return "dark";
    if (name.includes("light")) return "light";
    return null;
}

/** Applies an Element theme name to the page, falling back to the OS preference if unknown. */
export function applyTheme(name: string | null | undefined): void {
    const scheme = schemeFor(name);
    if (scheme) document.documentElement.dataset.theme = scheme;
    else delete document.documentElement.dataset.theme;
}
