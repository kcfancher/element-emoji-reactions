import { describe, expect, it } from "vitest";

import { clientOrigin } from "./widget";

describe("clientOrigin", () => {
    it("uses the origin of an https parent", () => {
        expect(clientOrigin("https://matrix.example.org/#/room/!abc:example.org")).toBe("https://matrix.example.org");
    });

    it("falls back to any origin when the parent is missing", () => {
        expect(clientOrigin(null)).toBe("*");
        expect(clientOrigin("")).toBe("*");
    });

    it("falls back to any origin for an opaque custom scheme such as Element Desktop", () => {
        const origin = clientOrigin("vector://vector/webapp/");
        // Depending on the URL parser this is either the scheme origin or "*"; never "null".
        expect(origin === "*" || origin === "vector://vector").toBe(true);
    });

    it("falls back to any origin for an unparseable parent", () => {
        expect(clientOrigin("not a url")).toBe("*");
    });
});
