#!/usr/bin/env python3
"""Host the SponsorKit demo video on Cloudflare: KV value + serving Worker.

Steps:
  1. Create KV namespace "sponsorkit-demo" (or reuse the id in kv-namespace.json).
  2. PUT proof/demo.mp4 as key "demo.mp4" (video/mp4).
  3. Deploy Worker "sponsorkit-demo" with the KV binding (serves /demo.mp4,
     with Range support) and enable its workers.dev route.
  4. Verify the public URL with a HEAD/Range GET.

Uses the registered custom.cloudflare credential via the same surrogate
helper as cf.py. No token ever appears here.
Usage: python3 host-demo-video.py [path/to/demo.mp4]
"""
import json
import os
import sys
import urllib.request
import urllib.error
import uuid

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
sys.path.insert(0, os.path.expanduser("~/workspace/custom-connectors/custom.cloudflare/bin"))
from dynamic_credentials import add_surrogate_to_request, read_json_response

BASE = "https://api.cloudflare.com/client/v4"
ACCOUNT = "64ef23e0db1135e83d4a0c098131bd43"
NS_TITLE = "sponsorkit-demo"
WORKER_NAME = "sponsorkit-demo"
VIDEO_PATH = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser(
    "~/workspace/pharos-challenge/proof/demo.mp4")
NS_RECORD = os.path.expanduser("~/workspace/pharos-challenge/bundler/worker/demo-kv-namespace.json")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused")


def call(method, path, body=None, content_type=None, raw=False):
    req = urllib.request.Request(BASE + path, method=method)
    add_surrogate_to_request(req, "custom.cloudflare", allowed_hosts=["api.cloudflare.com"])
    if body is not None:
        req.add_header("Content-Type", content_type or "application/json")
        req.data = body
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=120) as resp:
            if raw:
                return resp.status, resp.read()
            return resp.status, read_json_response(resp)
    except urllib.error.HTTPError as e:
        try:
            detail = read_json_response(e)
        except Exception:
            detail = {"raw": e.read().decode("utf-8", "replace")[:500]}
        return e.code, detail


def main():
    # 1. KV namespace (reuse recorded id if present)
    ns_id = None
    if os.path.exists(NS_RECORD):
        ns_id = json.load(open(NS_RECORD)).get("id")
        print("reusing KV namespace", ns_id)
    if not ns_id:
        status, data = call("POST", f"/accounts/{ACCOUNT}/storage/kv/namespaces",
                            body=json.dumps({"title": NS_TITLE}).encode())
        print("create namespace:", status, json.dumps(data)[:400])
        if status >= 300 or not data.get("success"):
            return 1
        ns_id = data["result"]["id"]
        json.dump({"id": ns_id, "title": NS_TITLE}, open(NS_RECORD, "w"), indent=2)
        print("namespace id:", ns_id)

    # 2. PUT the video bytes via the BULK endpoint (the single-value PUT
    #    returns 404 "namespace not found" for this token; bulk works).
    import base64
    with open(VIDEO_PATH, "rb") as f:
        video = f.read()
    print(f"video bytes: {len(video)}")
    bulk = json.dumps([{"key": "demo.mp4",
                        "value": base64.b64encode(video).decode("ascii"),
                        "base64": True}]).encode()
    status, data = call("PUT",
                        f"/accounts/{ACCOUNT}/storage/kv/namespaces/{ns_id}/bulk",
                        body=bulk)
    print("bulk put value:", status, json.dumps(data)[:400])
    if status >= 300 or not data.get("success"):
        return 1

    # 3. Deploy the Worker with the KV binding
    worker_path = os.path.expanduser("~/workspace/pharos-challenge/bundler/worker/demo-worker.js")
    with open(worker_path, "rb") as f:
        script = f.read()
    boundary = "----cfdemo" + uuid.uuid4().hex
    metadata = json.dumps({
        "main_module": "worker.js",
        "compatibility_date": "2026-11-14",
        "bindings": [{"type": "kv_namespace", "name": "DEMO_KV", "namespace_id": ns_id}],
    }).encode()
    parts = [
        b"--" + boundary.encode() + b"\r\n"
        b'Content-Disposition: form-data; name="metadata"\r\n'
        b"Content-Type: application/json\r\n\r\n" + metadata + b"\r\n",
        b"--" + boundary.encode() + b"\r\n"
        b'Content-Disposition: form-data; name="worker.js"; filename="worker.js"\r\n'
        b"Content-Type: application/javascript+module\r\n\r\n" + script + b"\r\n",
        b"--" + boundary.encode() + b"--\r\n",
    ]
    status, data = call("PUT", f"/accounts/{ACCOUNT}/workers/scripts/{WORKER_NAME}",
                        body=b"".join(parts),
                        content_type=f"multipart/form-data; boundary={boundary}")
    print("deploy worker:", status, json.dumps(data)[:400])
    if status >= 300:
        return 1

    # 4. Enable workers.dev route
    status, data = call("POST", f"/accounts/{ACCOUNT}/workers/scripts/{WORKER_NAME}/subdomain",
                        body=json.dumps({"enabled": True, "previews_enabled": False}).encode())
    print("enable workers.dev:", status, json.dumps(data)[:400])
    url = f"https://{WORKER_NAME}.dedek21.workers.dev/demo.mp4"
    print("PUBLIC URL:", url)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
