# Deploying Emoji Reactions

This guide is for server admins. You install two things, once each:

- **The widget:** prebuilt static files in `dist/`, served from a web server.
- **The Synapse module:** one Python file, `synapse-module/element_emoji_reactions.py`. It adds the widget
  to every room and pre-answers Element's "Continue" prompt for members on this homeserver.

Users and room moderators have nothing to set up.

**Status:** Tested on Synapse 1.165.0 with Element Web and Element Desktop 1.12.35 (Debian package and
Docker Compose, SQLite and PostgreSQL, workers, and federation). Not yet tested under the load of very large
rooms. Follow steps 1 to 3 on a test homeserver first if you have one; otherwise keep
`add_to_existing_rooms: false` until step 3 passes.

This guide assumes the following (adjust to match your server):

- Synapse 1.165.0 and Element Web or Element Desktop 1.12.35.
- The widget is served at `https://reactions.example.org/` (any hostname works except the one serving
  Element).
- Commands assume Synapse installed from the Debian package (service `matrix-synapse`, config in
  `/etc/matrix-synapse/homeserver.yaml`, Python in `/opt/venvs/matrix-synapse/`). Docker Compose differences
  are noted inline and assume the service is called `synapse`.
- Run commands from this project folder, except `docker compose` commands, which run from the folder with
  Synapse's Compose file.

## 1. Host the widget

1. Copy the contents of `dist/` to the web server (no build needed).

    ```bash
    sudo mkdir -p /var/www/emoji-reactions
    sudo cp -r dist/. /var/www/emoji-reactions/
    ```

2. Add a site for the widget to the web server, following these rules:
    - Serve over **HTTPS** on **a hostname of its own**. A widget on the same hostname as Element could read
      the user's Element session and act as them.
    - Do not send an `X-Frame-Options` header or a `frame-ancestors` policy, so Element can embed the page.
    - Send `index.html` with `Cache-Control: no-cache`. Files in `assets/` can be cached long-term.

    Adapt this nginx example:

    ```nginx
    server {
        listen 443 ssl;
        server_name reactions.example.org;
        # TLS certificate lines as for your other sites.

        root /var/www/emoji-reactions;
        index index.html;

        location / {
            try_files $uri $uri/ =404;
            add_header Cache-Control "no-cache" always;
        }

        location /assets/ {
            add_header Cache-Control "public, max-age=31536000, immutable";
        }
    }
    ```

3. Load the new site.

    ```bash
    sudo nginx -t && sudo systemctl reload nginx
    ```

4. Verify by opening `https://reactions.example.org/` in a browser. It should show the heading "Emoji
   Reactions" and one sentence saying the page only works as a widget inside Element (in German if your
   browser is set to German).

## 2. Install the module

1. Copy the module into its own folder. Do not put it inside Synapse's installation, where an upgrade may
   overwrite it.

    ```bash
    sudo install -D -m 644 synapse-module/element_emoji_reactions.py /opt/element-emoji-reactions/element_emoji_reactions.py
    ```

2. Add that folder to Synapse's `PYTHONPATH` (for every Synapse process if you run workers):
    - **Debian package:** run `sudo systemctl edit matrix-synapse`, add these two lines, and save:

        ```ini
        [Service]
        Environment=PYTHONPATH=/opt/element-emoji-reactions
        ```

      If `PYTHONPATH` is already set for other modules, put both folders in it, separated by `:`.

    - **Docker Compose:** add volume `/opt/element-emoji-reactions:/opt/element-emoji-reactions:ro` and
      environment variable `PYTHONPATH: /opt/element-emoji-reactions` to the Synapse service, then run
      `docker compose up -d`.

3. Verify Synapse's Python can import the module (no output means success):

    ```bash
    # Debian package
    sudo -u matrix-synapse env PYTHONPATH=/opt/element-emoji-reactions /opt/venvs/matrix-synapse/bin/python -c "import element_emoji_reactions"
    # Docker Compose
    docker compose exec synapse python -c "import element_emoji_reactions"
    ```

4. Add the module to `homeserver.yaml`. If a `modules:` list already exists, add this entry to it; a second
   `modules:` key replaces the first.

    ```yaml
    modules:
        - module: element_emoji_reactions.ElementEmojiReactions
          config:
              widget_url: "https://reactions.example.org/"
              add_to_existing_rooms: false
    ```

These are the only two settings:

- `widget_url` (required): the `https://` address from step 1 with nothing after it, not even `index.html`
  (the module appends what Element needs). Choose it once, and read "Two things not to do" below before
  ever changing it.
- `add_to_existing_rooms` (default `false`): covers new rooms only when `false`, and existing rooms too when
  `true`. Leave it `false` until step 4. Write `true` or `false` without quotes.

An invalid value or misspelled setting name stops Synapse from starting.

## 3. Restart and check

1. Restart Synapse.

    ```bash
    sudo systemctl restart matrix-synapse     # Debian package
    docker compose restart synapse            # Docker Compose
    ```

    If you run workers, restart all of them too.

2. Find the module's line in Synapse's log. The Debian package usually logs to
   `/var/log/matrix-synapse/homeserver.log`; otherwise use the file in your Synapse log configuration.

    ```bash
    sudo grep "element_emoji_reactions" /var/log/matrix-synapse/homeserver.log | tail    # Debian package
    docker compose logs synapse | grep "element_emoji_reactions" | tail                  # Docker Compose
    ```

    You should see:

    ```
    element_emoji_reactions: loaded, widget at https://reactions.example.org/?roomId=…
    ```

    - If Synapse does not start, the error names `element_emoji_reactions` (with the Debian package, check
      `sudo journalctl -u matrix-synapse -n 50`). Fix the path (step 2.2) or config (step 2.4). To get
      Synapse running again immediately, remove the entry from `modules:` and restart.
    - If Synapse runs without logging this line, your log configuration hides INFO messages. Add
      `element_emoji_reactions: {level: INFO}` under `loggers:` in Synapse's log configuration and restart.

3. Check the widget in Element with two accounts on this homeserver, A and B:
    1. A creates a room (not a direct chat). Room info → Extensions lists **Emoji Reactions**.
    2. A invites B. B joins and opens **Emoji Reactions**. **B must not see "Continue".** B sees a list of
       permissions and approves it. (A never sees "Continue" because A's account added the widget.)
    3. A creates a second room and invites B. B opens the widget there, and Element asks nothing.

    If `homeserver.yaml` sets `default_power_level_content_override`, repeat check 1 for both a public room
    and a private room.

    If creating a room fails with a "403" error, remove the entry from `modules:`, restart, and report it to
    the widget's maintainers with the log lines containing `im.vector.modular.widgets` (after removing room
    IDs, user IDs, and server names).

## 4. Add the widget to existing rooms

Do this only after step 3 passes. Read this first:

- **You cannot undo this all at once.** Afterward, you can only remove the widget room by room.
- The module adds the widget under the name of the local member with the highest power level in each room.
  Each room shows "Emoji Reactions widget added by _name_". Tell users beforehand (section 5 has a sample
  announcement).
- The module skips spaces, video rooms, direct chats, rooms replaced by an upgrade, rooms that already have
  the widget, and rooms where someone removed it.
- **If you run bridges,** bridged rooms count too and get the widget under the bridge bot's name. New bridged
  rooms get it either way; this setting only controls existing rooms.

Steps:

1. In `homeserver.yaml`, set `add_to_existing_rooms: true`.
2. Restart Synapse (step 3.1).
3. The run starts 30 seconds after Synapse starts. When it finishes, check the log (step 3.2) for a line like
   this (with workers, in the log of the process that runs background tasks, which is the main process unless
   `run_background_tasks_on` is set):

    ```
    element_emoji_reactions: added the widget to N existing rooms, with 0 errors
    ```

    A warning appears only if some rooms have no local member who can add widgets:

    ```
    element_emoji_reactions: no local member may add widgets in N rooms: !abc…, !def…, !ghi…
    ```

    To cover those rooms, give a local member the power level to change widgets there and restart. Rooms run
    from other servers usually stay in this list and can be ignored.

    If the error count is not 0, each failed room logs its own line:
    `element_emoji_reactions: could not handle room …`. If no summary line appears, the whole run failed;
    search the log for `element_emoji_reactions` and read the error that follows it.

4. Check one existing room as in step 3.3, using an account other than the one in the room's "widget added
   by" line.

Leave `add_to_existing_rooms: true` enabled. Every restart repeats the run without changing rooms already
handled, and picks up rooms missed at creation: upgraded rooms, rooms created with unusual power levels, and
rooms created on other homeservers.

## 5. What users see

1. Every room has **Emoji Reactions** under Room info → Extensions.
2. The first time a user opens the widget on a device, Element asks them to approve four permissions. Users
   should leave "Remember my selection for this widget" checked; that covers every room on that device. You
   cannot remove this prompt.
3. The widget lists recent messages with reactions or a thread. Click a message to see who reacted, grouped
   by emoji. Click **Copy names** to copy the list. Click **N replies in thread** to see the replies. Press
   **Esc** to go back.

Two cases are not covered: members from other homeservers must click "Continue" once in each room, and
Element X does not show room widgets.

Sample announcement to send before step 4: _"Every room now has Emoji Reactions under Room info →
Extensions. It shows who reacted with what, and never posts anything. The first time you open it, Element
asks for four permissions. Leave 'Remember my selection' on and click Approve. It won't ask again on that
computer."_

There is a second reason to announce it. Element's "Continue" prompt warns that a widget may share data, such
as the user ID and room ID, with the widget's site. Because the module pre-answers that prompt for local
members, they never see the warning. Two things reach the widget's site: web server access logs record room
IDs and users' IP addresses, and the page runs in each user's Element with the permissions they approve, so
it can read room messages, including encrypted ones. Only host a copy you trust.

## Updating and removing

- **Update the widget:** back up the old folder, then copy the new `dist/` over it (step 1.1).
- **Update the module:** back up the old file, replace it (step 2.1), and restart Synapse.
- **Roll back:** restore the old folder or file, then run `sudo touch /var/www/emoji-reactions/index.html` so
  browsers reload it (for the widget) or restart Synapse (for the module).
- **After a Synapse upgrade:** repeat step 3. The module uses Synapse internals in three places (marked
  `SYNAPSE INTERNALS` in the file). If an upgrade breaks them, the log shows `element_emoji_reactions`
  errors, and either members see "Continue" again or the module stops picking up existing rooms. Nothing else
  breaks.
- **Disable the module:** remove its entry from `modules:` and restart Synapse. Widgets already in rooms keep
  working.
- **Remove the widget from a room:** go to Room info → Extensions → the widget's menu → **Remove for
  everyone**. The module does not add it back. To remove it everywhere, disable the module first, then remove
  it from every room. Keep hosting the files until you finish.

### Two things not to do

- **Do not change `widget_url` once rooms have the widget.** Existing rooms keep the old address, so the
  module ignores them and new members see "Continue".
- **Do not edit the widget in a room or add a second copy** (for example, through `/devtools` or
  `/addwidget`). The module ignores a widget whose address changed, and a second copy shows every member the
  "Continue" prompt.

## Troubleshooting

- **Synapse does not start.** Run the import check (step 2.3). Verify `widget_url` starts with `https://` and
  has nothing after the address, `add_to_existing_rooms` is `true` or `false` without quotes, and both names
  are spelled correctly.
- **A new room has no Emoji Reactions widget.** Expected for direct chats, spaces, and video rooms. Rooms
  created with unusual power levels get the widget at the next restart (step 4). Otherwise, search the log
  for `element_emoji_reactions`.
- **A local member sees "Continue".** Search the log for `element_emoji_reactions` errors. The most likely
  cause is a Synapse upgrade. With workers, joins are missed while the background-tasks process is down; the
  next existing-rooms run (step 4) catches up.
- **The permission prompt comes back.** Expected on a new device or browser, or after signing out.
- **The widget is blank.** Verify the site uses HTTPS and sends no `X-Frame-Options` header or
  `frame-ancestors` policy. If you remove one, run `sudo touch /var/www/emoji-reactions/index.html` so
  browsers drop the cached policy.
- **The widget stays on "Connecting to Element…".** `widget_url` must serve the page directly without
  redirecting to another hostname.
- **A message or thread is missing.** The widget covers the 1000 most recent messages Element has loaded, but
  looks for threads and reads all reactions only for the newest 50; older ones can be missing or show too few
  until opened. Scroll up in the room to load more, then click **Refresh**.

**Module load:** Synapse reads a room's full current state for the module after every new event. This is
cheap for an organization's own rooms, but if local users are in very large federated rooms, watch Synapse's
load after installing.

**Widget load:** Opening the widget or clicking **Refresh** sends Synapse about 200 small requests (plus a
few more for messages with over 100 reactions). An open thread sends about two requests per reply every 2
minutes. Requests that fail right after opening are retried up to three times. Account for this if a proxy in
front of Synapse limits requests per user.

## What it never does

- **The widget** never posts to a room, sees only its own room and what the viewer can see, and stores
  nothing.
- **The module** adds only the widget and pre-answers its "Continue" prompt. It never adds back a removed
  widget, never changes a widget already in a room, never overrides a member who chose **Revoke permissions**
  in the widget's menu, and never reads messages.
