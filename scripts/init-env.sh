#!/usr/bin/env bash
# Creates .env, generates empty secrets, and the directories LibreChat mounts.
set -euo pipefail
cd "$(dirname "$0")/.."

python3 - << 'PY'
import os
import secrets
from pathlib import Path

root = Path(".")
example = root / ".env.example"
env_path = root / ".env"
if not example.exists():
    raise SystemExit("Missing .env.example")

existed = env_path.exists()
text = env_path.read_text() if existed else example.read_text()
lines = text.splitlines()
values = {}
for line in lines:
    stripped = line.strip()
    if not stripped or stripped.startswith("#") or "=" not in line:
        continue
    key, value = line.split("=", 1)
    values[key] = value

generated = []

def empty(value):
    return value is None or value.strip() == ""

def put(key, value):
    global lines
    found = False
    updated = []
    for line in lines:
        if line.startswith(f"{key}=") and not line.lstrip().startswith("#"):
            updated.append(f"{key}={value}")
            found = True
        else:
            updated.append(line)
    if not found:
        if updated and updated[-1] != "":
            updated.append("")
        updated.append(f"{key}={value}")
    lines = updated
    values[key] = value
    generated.append(key)

specs = {
    "CREDS_KEY": lambda: secrets.token_hex(32),
    "CREDS_IV": lambda: secrets.token_hex(16),
    "JWT_SECRET": lambda: secrets.token_urlsafe(48),
    "JWT_REFRESH_SECRET": lambda: secrets.token_urlsafe(48),
    "MEILI_MASTER_KEY": lambda: secrets.token_urlsafe(32),
    "ADMIN_PANEL_SESSION_SECRET": lambda: secrets.token_urlsafe(48),
    "BRIDGE_NOTIFY_TOKEN": lambda: secrets.token_urlsafe(32),
    "POSTGRES_PASSWORD": lambda: secrets.token_urlsafe(24),
}
for key, generate in specs.items():
    if empty(values.get(key)):
        put(key, generate())

if not existed:
    put("UID", str(os.getuid()))
    put("GID", str(os.getgid()))

domain = values.get("DOMAIN", "").strip()
if domain and "example.com" not in domain:
    if "example.com" in values.get("DOMAIN_CLIENT", "example.com"):
        put("DOMAIN_CLIENT", f"https://{domain}")
    if "example.com" in values.get("DOMAIN_SERVER", "example.com"):
        put("DOMAIN_SERVER", f"https://{domain}")
    admin = values.get("ADMIN_DOMAIN", "")
    if empty(admin) or "example.com" in admin:
        put("ADMIN_DOMAIN", f"admin.{domain}")

env_path.write_text("\n".join(lines) + "\n")
env_path.chmod(0o600)

for rel in ("images", "uploads", "logs", "skill", "backups"):
    (root / rel).mkdir(exist_ok=True)

print(f"Ready: {env_path.resolve()}")
if generated:
    print("Filled:", ", ".join(generated))
else:
    print("Secrets already present. Existing keys were left untouched.")

pending = []
placeholders = {
    "DOMAIN": "chat.example.com",
    "ACME_EMAIL": "you@example.com",
    "OPENCODE_API_KEY": "",
    "GOOGLE_WORKSPACE_MCP_CLIENT_ID": "",
    "GOOGLE_WORKSPACE_MCP_CLIENT_SECRET": "",
    "TELEGRAM_BOT_TOKEN": "",
    "TELEGRAM_ALLOWED_USER_IDS": "",
    "TELEGRAM_CHAT_ID": "",
    "LIBRECHAT_API_KEY": "",
    "LIBRECHAT_AGENT_ID": "",
}
for key, placeholder in placeholders.items():
    value = values.get(key, "")
    if empty(value) or value == placeholder or "PEGA" in value or "example.com" in value:
        pending.append(key)
if pending:
    print("Still to fill:", ", ".join(pending))
else:
    print("No required key is missing.")
PY
