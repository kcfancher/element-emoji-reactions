import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

/**
 * Builds a self-contained static page in `dist/` for Element to embed in an iframe; it needs
 * nothing from the host except widget API messages.
 */
export default defineConfig({
    // Relative asset URLs so the build works from any path on any host.
    base: "./",
    plugins: [react()],
    build: {
        target: "es2022",
        sourcemap: false,
    },
    test: {
        environment: "happy-dom",
    },
});
