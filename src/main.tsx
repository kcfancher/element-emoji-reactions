import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App";
import { setLanguage, t } from "./i18n";
import { readParams } from "./params";
import { VotesStore } from "./store";
import { applyTheme } from "./theme";
import { connect } from "./widget";
import "./style.css";

const params = readParams(window.location.search);
document.documentElement.lang = setLanguage(params.lang ?? navigator.language);
applyTheme(params.theme);

const root = createRoot(document.getElementById("root")!);

if (!params.widgetId) {
    // Opened directly in a browser; also serves as the deployment health check.
    root.render(
        <div className="notice">
            <h1>{t.title}</h1>
            <p>{t.notWidget}</p>
        </div>,
    );
} else {
    const connection = connect(params.widgetId, params.parentUrl, {
        roomId: params.roomId,
        onTheme: applyTheme,
    });
    const store = new VotesStore(connection);
    root.render(
        <StrictMode>
            <App store={store} />
        </StrictMode>,
    );
}
