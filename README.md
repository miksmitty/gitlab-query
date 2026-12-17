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

In the page click **Settings**, enter URL `http://localhost:3181` and token `local-demo-token-only`, press **Save & test**.
Then click **Run query** with the example epic address — you'll see a sample programme with child epics and
reporting-update comments. Stop the demo with `Ctrl+C` when you're done.

## 4. Connect to your real GitLab

1. In GitLab: click your avatar → **Edit profile** → **Access tokens** → **Add new token**.
   Name it `gitlab-query`, tick **`read_api`**, and tick **`read_user`** only if you want the page to show
   your name. Set an expiry, create it, and **copy the token now** (GitLab shows it once). It usually starts
   with `glpat-`. Deploy tokens, runner tokens, and pipeline trigger tokens will not work.
2. In the gitlab-query page: **Settings** → enter your GitLab address (e.g. `https://gitlab.mycompany.com`,
   just the site, no path) → paste the token → **Save & test**.
   The page runs a checklist: address, token type, network, certificate, scopes, and expiry.
   You should see `Connected as <your name>`. Warnings (amber) still save; a failure does not, until you
   choose **Save anyway**.

The settings are stored in a file called `.env` next to `server.js` (it is excluded from git, so it can't be
uploaded by accident). The token is only sent to the GitLab host you entered. If that host redirects to a
sign-in page on another site, the token is not sent there.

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
| Couldn't find the host / timed out | Connect the VPN. Company GitLab names often resolve only there. |
| Certificate is not trusted | The network is intercepting HTTPS. Ask IT for the company CA and paste it under **Settings → Company network**. |
| A sign-in page answered | The address is behind single sign-on, or it is not the GitLab API. Use the site root. Ask IT whether `/api/v4` accepts a personal access token. The token was not sent to the sign-in site. |
| Token was rejected | Wrong, expired, revoked, or only part of it was copied. Create a new one. Check it belongs to this GitLab, not gitlab.com. |
| Missing `read_api` / cannot use this deploy (or runner, trigger, feed) token | Create a personal access token with **read_api**. Those other token types cannot call the API. |
| Free plan | Epics need Premium or Ultimate. Point Settings at the GitLab that hosts your epics. |
| `GitLab 404 …` | GitLab uses 404 when the token cannot see a private group, even if that group opens in your browser. The token has to be from the same account, with `read_api`. Paste the address from the epic page (`/-/epics/` or `/-/work_items/`). A child epic in a group you can't see shows an error on that child only. |
| `That address is on …, not the configured GitLab` | The pasted address is on a different GitLab than the one in Settings. |
| Page shows no comments | Untick filters; system notes are hidden unless you tick *Include system notes*. |

**Company network.** Open **Settings → Company network** and fill in only what the test asks for:

- **Proxy URL** — `http://proxy.company.com:8080`. A username and password can be included (`http://user:password@proxy.company.com:8080`); the password stays in `.env` and is not shown again. Leave the field blank to keep a saved proxy, including its password, or to use `HTTPS_PROXY` / `HTTP_PROXY`. Changing the proxy asks for the token again, so the saved token is not sent through a different proxy. **Connect directly** ignores the proxy (use this when the VPN reaches GitLab and the proxy does not). Hosts in `NO_PROXY` are also contacted directly. `localhost` is always direct unless you type a proxy.
- **Company CA certificate** — paste the PEM text (it contains `-----BEGIN CERTIFICATE-----`), or put the file in the `certs` folder and enter only its file name. A path set in `GITLAB_CA_FILE` before startup is still used. You can also start the tool with `NODE_EXTRA_CA_CERTS=/path/to/company-ca.pem`.

The same proxy and CA are used for epic queries, not only for the connection test. SOCKS proxies are not supported.

## Notes

- The server only listens on your own machine (`127.0.0.1`), port 3180 (change with `PORT=…`).
- Alternatively set `GITLAB_URL` and `GITLAB_TOKEN` as environment variables instead of using Settings. On your own machine those values stay in `.env`. On the hosted app, each signed-in person has their own saved settings.
- Uses the GitLab REST epics API (`/groups/:id/epics`, `…/epics`, `…/issues`, `…/notes`).
- Behind a path-prefixed proxy it works too (the page uses relative URLs).
