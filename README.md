# Emoji Reactions widget for Element

An Element widget that shows everyone who reacted to a message, grouped by emoji, so you can use reactions
as a lightweight vote. It runs in standard Element Web and Element Desktop. Users install nothing, and the
widget never posts to the room.

The project has two parts:

- **The widget** (`src/`, built into `dist/`): a static page that Element embeds in a room.
- **The Synapse module** (`synapse-module/element_emoji_reactions.py`): adds the widget to every room, so
  users and moderators have nothing to set up.

[DEPLOYMENT.md](DEPLOYMENT.md) covers installing and running the project. This file is for developers.

This is an independent project. It is not affiliated with or endorsed by Element.

## What the widget does

- The widget lists recent messages with reactions or a thread, most recent activity first, with the same emoji
  counters Element shows under each message.
- Click a message to see who reacted, under one heading per emoji. Click **Copy names** to copy the list.
- A message with a thread shows "💬 N replies in thread". Click it to open the thread, then click any reply
  to see who reacted. The message's voter list has the same link.
- New reactions appear and removed ones disappear while the widget is open. Open threads reload every 2
  minutes. Click **Refresh** to reload immediately.
- The widget follows Element's theme (light or dark) and language (German, otherwise English). Press **Esc**
  to go back one screen.

## Limits

- The list covers the 1000 most recent messages Element has loaded for the room. Scroll up in the room and
  click **Refresh** to load more, up to that limit; older messages cannot be shown.
- For the 50 most recent messages, the widget asks the homeserver for all reactions and for threads on open
  and on **Refresh** (about 200 small requests), because Element does not give widgets all reactions or
  reliably report which messages have threads.
- For older messages, the list shows only reactions Element passes on, so counts may be low or messages may
  be missing. Opening a message always loads all its reactions.
- Thread reply counts and edited message text update only on **Refresh**.
- Polls and stickers are not listed, even if they have reactions.
- While a thread is open, the widget reloads all its replies and their reactions every 2 minutes (about two
  requests per reply).

## Code

| File                                           | What it holds                                                        |
| ---------------------------------------------- | -------------------------------------------------------------------- |
| `src/widget.ts`                                | Connection to Element through the widget API.                        |
| `src/store.ts`                                 | State: message list, voter lists, threads, and live updates.         |
| `src/reactions.ts`                             | Pure helpers to parse reactions, group voters, and preview messages. |
| `src/App.tsx`, `src/style.css`                 | The three screens: message list, voter list, and thread.             |
| `src/i18n.ts`, `src/theme.ts`, `src/params.ts` | English and German text, light/dark theme, and URL parameters.       |
| `synapse-module/element_emoji_reactions.py`    | The Synapse module (tests in `test_element_emoji_reactions.py`).     |

## Building and testing

Building and testing the widget requires Node 22 and pnpm. The module's tests need only Python 3.10+.

```bash
pnpm install
pnpm lint:types
pnpm test
pnpm build                                        # writes dist/
python3 -m unittest discover -s synapse-module    # the module's tests
```

`dist/` is tracked in Git so admins can host it without building. After changing `src/`, run `pnpm build`
and commit `dist/`. If you add or update a widget dependency, update `public/THIRD-PARTY-NOTICES.txt` too;
the build copies it into `dist/`.

The module's tests mock Synapse's API to test the module's logic, not real Synapse integration. See
[DEPLOYMENT.md](DEPLOYMENT.md) for tested versions.

## Trying the widget in Element

1. Run `pnpm build && pnpm serve` to serve the widget at http://127.0.0.1:5175/ until stopped.
2. In a test room where you can change widgets, send:

    ```
    /addwidget http://127.0.0.1:5175/?roomId=$matrix_room_id&theme=$org.matrix.msc2873.client_theme&lang=$org.matrix.msc2873.client_language
    ```

3. Open it from Room info → Extensions, where it is called "Custom", and approve the permissions.
4. React to a message and a thread reply, and verify both appear.

After code changes, rerun `pnpm build`, then close and reopen the widget.

## License

Copyright 2026 Keli Fancher

This project is licensed under the [Apache License 2.0](LICENSE). The built widget also contains code from
other projects. Their notices are in [THIRD-PARTY-NOTICES.txt](public/THIRD-PARTY-NOTICES.txt).
