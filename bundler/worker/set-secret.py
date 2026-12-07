#!/usr/bin/env python3
"""Set the EXECUTOR_PRIVATE_KEY Worker secret for sponsorkit-bundler.

Reads the executor key from ../executor-key.json (mode 600) and sets it as a
Cloudflare Worker secret via the stored custom.cloudflare credential.
The key is NEVER printed, logged, or written anywhere else.

Usage: python3 set-secret.py
"""
import json
import sys

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
sys.path.insert(0, "/home/hatch/workspace/custom-connectors/custom.cloudflare/bin")
from cf import call

ACCOUNT_ID = "64ef23e0db1135e83d4a0c098131bd43"
SCRIPT = "sponsorkit-bundler"
KEY_FILE = "/home/hatch/workspace/pharos-challenge/bundler/executor-key.json"

with open(KEY_FILE, "r") as f:
    raw = json.load(f)
key = raw.get("data", [{}])[0].get("private_key") or raw.get("private_key")
if not key or not key.startswith("0x"):
    print("ERROR: could not read executor private key from key file")
    sys.exit(1)

status, data = call(
    "PUT",
    f"/accounts/{ACCOUNT_ID}/workers/scripts/{SCRIPT}/secrets",
    body=json.dumps({"name": "EXECUTOR_PRIVATE_KEY", "text": key, "type": "secret_text"}).encode("utf-8"),
)
# Print ONLY the status — never the key or the request body.
ok = status < 300
print(json.dumps({"http_status": status, "secret_set": ok, "name": "EXECUTOR_PRIVATE_KEY"}))
sys.exit(0 if ok else 1)
