# gitlab-query

A small local web page for asking GitLab questions like *"show me every comment on this parent epic,
plus all of its child epics"* — handy when status updates are posted as comments on epics.

- Paste an epic address → get the epic, its comments, and all child epics (and their comments), as a tree.
- Filter comments by text or author, show only comments since a date, optionally list linked issues.
- Export as Markdown, a web page, CSV (opens in Excel) or JSON.
- **Read-only**: it never changes anything in GitLab.
- No installation step and no dependencies — just Node.js.

## 1. What you need

1. **Node.js 18 or newer.** Check by running `node -v` in a terminal. If it's missing or older, install the LTS
   version from <https://nodejs.org>.
2. **A GitLab account that can see the epics** (epics need a GitLab edition that includes them, e.g. Premium/Ultimate).
3. **A personal access token** (step 3 below). You don't have one yet? It takes a minute.

## 2. Get the code and start it

```bash
git clone https://github.com/miksmitty/gitlab-query.git
cd gitlab-query
node server.js
```

(No git? Use the green **Code → Download ZIP** button on GitHub, unzip, open a terminal in that folder, run `node server.js`.)

You should see `gitlab-query is running — open http://localhost:3180`. Open that address in your browser.
Leave the terminal window open while you use it; press `Ctrl+C` there to stop it.

## 3. Try it first with the built-in demo (optional, no GitLab needed)

Open a **second** terminal in the same folder and run:

```bash
node mock/mock-gitlab.js
```

In the page click **Settings**, enter URL `http://localhost:3181` and token `demo-token`, press **Save & test**.
Then click **Run query** with the example epic address — you'll see a sample programme with child epics and
reporting-update comments. Stop the demo with `Ctrl+C` when you're done.

## 4. Connect to your real GitLab

1. In GitLab: click your avatar → **Edit profile** → **Access tokens** → **Add new token**.
   Name it `gitlab-query`, tick only **`read_api`**, set an expiry, create it, and **copy the token now**
   (GitLab shows it once).
2. In the gitlab-query page: **Settings** → enter your GitLab address (e.g. `https://gitlab.mycompany.com`,
   just the site, no path) → paste the token → **Save & test**.
   You should see `✓ Connected as <your name>`.

The settings are stored in a file called `.env` next to `server.js` (it is excluded from git, so it can't be
uploaded by accident). The token is only ever sent to the GitLab address you entered.

## 5. Run a query

**Epic report** tab → paste the epic's address from your browser, e.g.
`https://gitlab.mycompany.com/groups/my-group/-/epics/12` → **Run query**.
(You can also type `my-group/sub-group&12`.) Options:

| Option | Meaning |
|---|---|
| Comments | include each epic's comments |
| Include system notes | also show automatic entries such as "changed label" |
| Child epics / depth | follow child epics this many levels down (default 3) |
| Linked issues | list issues attached to each epic |
| Comments since | only comments on or after this date |

**Find epics** tab → search a group (and its sub-groups) by words, label and state, then click a result.

Use **Export…** on the results to save the report.

## Troubleshooting

| You see | What to do |
|---|---|
| `command not found: node` / `needs Node.js 18` | Install Node LTS from nodejs.org, open a new terminal. |
| `Port 3180 is already in use` | It's already running — open <http://localhost:3180>. Or stop the other copy (`Ctrl+C` in its terminal). |
| `Couldn't reach https://…` | Wrong address, VPN not connected, or your network needs a proxy/internal certificate — see below. |
| `GitLab 401 … token rejected` | Token wrong, expired or revoked. Create a new one and save it in Settings. |
| `GitLab 403 … needs read_api` | The token was created without the `read_api` scope. |
| `GitLab 404 … not found, or no access` | Check the epic address, and that your account can open that epic in GitLab. A child epic in another group you can't see shows an error on that child only. |
| `That address is on …, not the configured GitLab` | The pasted address is on a different GitLab than the one in Settings. |
| Page shows no comments | Untick filters; system notes are hidden unless you tick *Include system notes*. |

**Company network?** Start it with these (only the ones you need):

```bash
# outbound proxy
NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://proxy.example.com:8080 node server.js
# internal certificate authority (self-signed / corporate HTTPS)
NODE_EXTRA_CA_CERTS=/path/to/company-ca.pem node server.js
```

## Notes

- The server only listens on your own machine (`127.0.0.1`), port 3180 (change with `PORT=…`).
- Alternatively set `GITLAB_URL` and `GITLAB_TOKEN` as environment variables instead of using Settings.
- Uses the GitLab REST epics API (`/groups/:id/epics`, `…/epics`, `…/issues`, `…/notes`).
- Behind a path-prefixed proxy it works too (the page uses relative URLs).
