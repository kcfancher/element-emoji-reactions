export interface WidgetParams {
    widgetId: string | null;
    parentUrl: string | null;
    roomId: string | null;
    theme: string | null;
    lang: string | null;
}

/** Reads the widget's URL parameters, treating unfilled Element `$...` templates as missing. */
export function readParams(search: string): WidgetParams {
    const params = new URLSearchParams(search);
    const get = (name: string): string | null => {
        const value = params.get(name)?.trim();
        return value && !value.startsWith("$") ? value : null;
    };
    return {
        widgetId: get("widgetId"),
        parentUrl: get("parentUrl"),
        roomId: get("roomId"),
        theme: get("theme"),
        lang: get("lang"),
    };
}
