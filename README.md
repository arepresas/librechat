# Company assistant

LibreChat on this server, 24/7, with three pieces the web app does not ship together:

- Gmail and Google Drive through Google's official MCP servers (each user connects their own account).
- Models from an OpenCode Go subscription, through an internal proxy.
- Telegram: you write to the bot and the agent replies; the agent can also message you.

Caddy requests the certificate and publishes only the chat and the admin panel. Mongo, Meilisearch, Postgres, the proxy, and the Telegram bridge have no public port.

Do not start the stack until the domain and keys are filled in. Without them Caddy cannot get a certificate and the proxy returns 503.

## What you need

- A Linux server with Docker and the Compose v2 plugin. Mongo 8 requires a CPU with AVX.
- A domain with two DNS names pointing at this server: chat and admin.
- Ports 80 and 443 open to the internet. Outbound HTTPS to `opencode.ai`, `googleapis.com`, `api.telegram.org`, and Let's Encrypt.
- About 4 GB of free RAM and a few GB of disk.
- A personal OpenCode Console key (`oc_sk_...`) from a workspace with Go, Go Plus, or Go Teams. A key from another product will not work.
- A Google Cloud project where you can create an OAuth client.
- A Telegram bot.

## Recreate on another server

```bash
git clone git@github.com:arepresas/librechat.git
cd librechat
./scripts/init-env.sh
```

Fill in `.env` and continue from step 2. The clone has no secrets and no data: each server generates its own.

## 1. Secrets and directories

```bash
chmod +x scripts/init-env.sh
./scripts/init-env.sh
```

That creates `.env` (mode 600), generates the internal keys, and creates `images`, `uploads`, `logs`, `skill`, and `backups`. Edit `.env` and run the script again: it does not overwrite keys that are already set, and if `DOMAIN` is no longer `example.com` it fills `DOMAIN_CLIENT`, `DOMAIN_SERVER`, and `ADMIN_DOMAIN`.

They must look like this, with no trailing slash:

```bash
DOMAIN=chat.example.com
ADMIN_DOMAIN=admin.chat.example.com
ACME_EMAIL=you@example.com
DOMAIN_CLIENT=https://chat.example.com
DOMAIN_SERVER=https://chat.example.com
OPENCODE_API_KEY=oc_sk_...
```

`UID` and `GID` come from the user who ran the script. LibreChat writes to the mounted directories as that user. If you later switch users: `sudo chown -R 1000:1000 images uploads logs skill` (the uid from `.env`).

## 2. DNS and firewall

Two A (or AAAA) records to the server IP. Do not use a bare IP: Let's Encrypt will not issue a certificate for that.

```bash
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo systemctl enable --now docker
```

## 3. Google: mail and documents

In [Google Cloud](https://console.cloud.google.com/), a new project or the company one.

APIs, with `gcloud` or from the console:

```bash
gcloud services enable gmail.googleapis.com drive.googleapis.com \
  gmailmcp.googleapis.com drivemcp.googleapis.com \
  --project=PROJECT_ID
```

Google Auth Platform:

- A clear app name, plus support and contact email.
- Audience **Internal** if everyone is in the same Google Workspace. That is what you want if it should stay connected for months without renewing consent.
- If you have to use **External**, refresh tokens in testing expire after 7 days. Publish to production when you can; otherwise you must click Connect again every week. Add the accounts under Test users.
- Data Access, add these by hand:

```text
https://www.googleapis.com/auth/gmail.readonly
https://www.googleapis.com/auth/gmail.compose
https://www.googleapis.com/auth/drive.readonly
https://www.googleapis.com/auth/drive.file
```

OAuth client, type **Web application**. Redirect URIs, exact, with your domain:

```text
https://chat.example.com/api/mcp/gmail/oauth/callback
https://chat.example.com/api/mcp/drive/oauth/callback
```

Paste the client id and secret into `GOOGLE_WORKSPACE_MCP_CLIENT_ID` and `GOOGLE_WORKSPACE_MCP_CLIENT_SECRET`.

Drive can read and work with files this connection opens or creates; it is not permission to empty the Drive. Google's `gmail.compose` scope is not limited to drafts: it can also send. The control is the agent, which must ask for confirmation before sending. The unverified-app warning is normal until Google reviews the sensitive scopes.

Calendar is commented out in `librechat.yaml`. To enable it, uncomment the block, enable `calendar-json.googleapis.com` and `calendarmcp.googleapis.com`, and register `https://chat.example.com/api/mcp/calendar/oauth/callback`.

## 4. Start

```bash
docker compose up -d
docker compose ps
```

- Chat: `https://chat.example.com`
- Admin: `https://admin.chat.example.com`
- On the server itself, bypassing Caddy: `http://127.0.0.1:3080`

Create the first account with email. That account is the admin. As soon as it exists, turn registration off:

```bash
# in .env
ALLOW_REGISTRATION=false
docker compose up -d api
```

In the web UI, MCP or the composer **+** menu: connect Gmail, then Drive. Each person authorizes their own Google account.

To try it on this machine without a domain, set `DOMAIN_CLIENT` and `DOMAIN_SERVER` to `http://localhost:3080` and start everything except Caddy:

```bash
docker compose up -d api telegram-bridge
```

Open `http://localhost:3080`. The admin panel will not work over HTTP. For Gmail and Drive, add these redirect URIs in Google Cloud:

```text
http://localhost:3080/api/mcp/gmail/oauth/callback
http://localhost:3080/api/mcp/drive/oauth/callback
```

## 5. The agent

Agents, new. Model: **OpenCode Go / deepseek-v4.1-flash** (high quota, tools, not used to train on your data). Instructions: paste `agent/company-assistant.md`. Tools: Gmail, Drive, and Telegram.

The API cannot wait for you to approve a tool. On the agent, allow Gmail, Drive, and Telegram without approval. Otherwise the Telegram bot stops in the middle of a mail.

Then:

1. Copy the agent id to `LIBRECHAT_AGENT_ID`.
2. Settings, Data & privacy, Agent API keys. Paste one into `LIBRECHAT_API_KEY`.
3. `docker compose up -d telegram-bridge`

The remote-access globe is for lending the agent to someone else. You do not need it to call your own agent.

## 6. Telegram

In BotFather, `/newbot`, and put the token in `TELEGRAM_BOT_TOKEN`. Start or restart the bridge and send the bot `/id`. That number goes in `TELEGRAM_ALLOWED_USER_IDS` and in `TELEGRAM_CHAT_ID`. Restart:

```bash
docker compose up -d telegram-bridge
```

Commands: `/start`, `/reset`, `/id`, `/status`. Private chats only. Anyone not on the list gets their id and nothing else; the agent is not called.

The bridge `/notify` listens on the Docker network, port 8787, and is not published. It is for an internal notice with the header `x-bridge-token: $BRIDGE_NOTIFY_TOKEN`. The agent does not use that route: it uses the `send_telegram` tool.

If LibreChat says it cannot find `node` when that tool runs:

```bash
docker compose exec api which node
```

Put that path in `command` for the `telegram` server in `librechat.yaml` and restart `api`.

## Models

The proxy talks to `https://opencode.ai/inference/go`. LibreChat cannot use the catalog directly: Go requires `Authorization: Bearer`, a product `User-Agent`, and the `x-opencode-session` header. The proxy sets them. The session comes from the conversation id, so each chat has its own.

The selector lists chat models that have tools and are not trained on what you send. Grok, GPT Luna, Muse, and Gemini are not there: on Go they exist only through the responses API, and LibreChat does not call it. The Anthropic endpoint is for Haiku and the Qwen models Go serves at `/v1/messages`.

Document search (RAG) uses `text-embedding-3-small` through the same proxy. Without `OPENCODE_API_KEY`, file chat does not index, and normal chat does not work either, until you set the key and run `docker compose up -d`.

The model list changes. The proxy refreshes the catalog every 15 minutes and drops models that train on your data. After a `docker compose pull` of LibreChat, if the selector is empty, restart `api`.

The default preset is **Company assistant** (`deepseek-v4.1-flash`). To change it, edit `modelSpecs` in `librechat.yaml` and run `docker compose up -d api`. The Telegram agent model is chosen in the UI when you create the agent, not in that file.

## Day to day

```bash
docker compose logs -f api telegram-bridge opencode-proxy caddy
docker compose pull && docker compose up -d
```

`restart: unless-stopped` plus Docker enabled in systemd covers a server reboot. `docker compose stop` does leave it stopped.

Backup, with the stack running or stopped:

```bash
mkdir -p backups
docker run --rm -v librechat-mongodb:/data -v "$PWD/backups":/backup alpine \
  tar czf /backup/mongo-$(date +%F).tgz -C /data .
cp .env backups/env-$(date +%F)
```

Also keep `librechat-app` (LibreChat sessions and files) if you care about history. `.env` is the only place with the keys: if it is lost, secrets are regenerated and everyone has to sign in again.

## Security

- The first user is admin. With registration open, anyone who can reach the domain can become admin. Close it.
- Mongo has no auth, on purpose, and only inside the Docker network. Do not publish a port for it.
- A mail or a PDF can try to give the model orders. The agent instructions treat that content as data. Still, do not let it send mail on its own: `gmail.compose` can send, and the protection is the confirmation the instructions require.
- The `oc_sk_` key spends your subscription. Do not put it in the browser or in a ticket.
- The bot only accepts user ids on the list. Do not add it to a group: the bridge ignores anything that is not a private chat.

## If something fails

| Symptom | Where to look |
| --- | --- |
| Caddy does not start, or the certificate never appears | `DOMAIN` and `ADMIN_DOMAIN` must differ, DNS must have propagated, ports 80 and 443 must be open. `docker compose logs caddy` |
| `redirect_uri_mismatch` | The Google URI and `DOMAIN_SERVER` must be identical, including `https` |
| The model says the key is missing, or 503 | `OPENCODE_API_KEY` and `docker compose up -d opencode-proxy api` |
| 400 MissingSessionID | The proxy should set the header. `docker compose logs opencode-proxy` |
| Telegram does not reply | Token, id on the list, and `LIBRECHAT_API_KEY` / `LIBRECHAT_AGENT_ID`. `/status` on the bot |
| The bot asks for approval and stops | Turn off required approval for the agent's tools |
| An uploaded PDF is not searchable | `rag_api` and the OpenCode key. `docker compose logs rag_api` |
| Permission denied on `uploads` | `UID`/`GID` in `.env` do not own the directory. `chown` as above |

Google marks these MCP servers as preview. If the URL or scope changes, the source is the LibreChat doc: [Google Workspace MCP](https://www.librechat.ai/docs/mcp_servers/google_workspace).
