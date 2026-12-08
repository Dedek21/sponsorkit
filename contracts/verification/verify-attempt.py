#!/usr/bin/env python3
"""Retry QuotaPaymaster source verification on the Pharos Atlantic explorer.

Backend: SocialScan command_api (per AgentFOS docs).
  https://api.socialscan.io/pharos-atlantic-testnet/v1/explorer/command_api/contract
Contract: 0x42fde424cc5e28a1d8eaf50a1a5448205673509e
Compiler: v0.8.24+commit.e11b9ed9, optimizer on / 200 runs, EVM cancun,
license MIT (3). Constructor args hex (no 0x prefix) are embedded below.
Reads the flattened source from QuotaPaymaster.flattened.sol next to this file.

Usage: python3 verify-attempt.py [--status-only] [--attempts N]
No secrets are used or needed. Prints exact HTTP status + response body
(truncated) for every attempt.
"""
import argparse
import json
import sys
import time
import urllib.request
import urllib.error
from pathlib import Path

HERE = Path(__file__).resolve().parent
API = "https://api.socialscan.io/pharos-atlantic-testnet/v1/explorer/command_api/contract"
ADDRESS = "0x42fde424cc5e28a1d8eaf50a1a5448205673509e"
CONTRACT_NAME = "QuotaPaymaster"
COMPILER = "v0.8.24+commit.e11b9ed9"
CTOR_ARGS = (
    "0000000000000000000000000000000071727de22e5e9d8baf0edac6f37da032"
    "000000000000000000000000b9ba1dc469024003c41518c3fcf8401dc3cdf499"
    "0000000000000000000000000000000000000000000000000011c37937e08000"
    "0000000000000000000000000000000000000000000000000000000000000003"
    "00000000000000000000000000000000000000000000000000470de4df820000"
)
HEADERS = {
    "Content-Type": "application/json",
    "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/120.0 Safari/537.36",
}

def show(label, status, body):
    body = body if isinstance(body, str) else body.decode("utf-8", "replace")
    print(f"--- {label} ---")
    print(f"HTTP {status}")
    print(body[:2000])
    print()

def get_sourcecode():
    url = (f"{API}?module=contract&action=getsourcecode&address={ADDRESS}")
    req = urllib.request.Request(url, headers=HEADERS)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            body = r.read().decode("utf-8", "replace")
            show("GET getsourcecode", r.status, body)
            return r.status, body
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        show("GET getsourcecode", e.code, body)
        return e.code, body
    except Exception as e:
        print(f"--- GET getsourcecode ---\nERROR: {type(e).__name__}: {e}\n")
        return None, str(e)

def post_verify(source):
    payload = {
        "module": "contract",
        "action": "verifysourcecode",
        "contractaddress": ADDRESS,
        "contractname": CONTRACT_NAME,
        "compilerversion": COMPILER,
        "optimizationUsed": 1,
        "runs": 200,
        "evmversion": "cancun",
        "licenseType": 3,
        "constructorArguements": CTOR_ARGS,
        "sourceCode": source,
    }
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(API, data=data, headers=HEADERS, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            body = r.read().decode("utf-8", "replace")
            show("POST verifysourcecode", r.status, body)
            return r.status, body
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        show("POST verifysourcecode", e.code, body)
        return e.code, body
    except Exception as e:
        print(f"--- POST verifysourcecode ---\nERROR: {type(e).__name__}: {e}\n")
        return None, str(e)

def is_verified(get_body):
    try:
        data = json.loads(get_body)
        result = data.get("result")
        if isinstance(result, list) and result:
            src = result[0].get("SourceCode", "")
            return bool(src and src.strip()), src
    except Exception:
        pass
    return False, ""

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--status-only", action="store_true")
    ap.add_argument("--attempts", type=int, default=3)
    ap.add_argument("--wait", type=int, default=30)
    args = ap.parse_args()

    status, body = get_sourcecode()
    verified, src = is_verified(body)
    if verified:
        flat = (HERE / "QuotaPaymaster.flattened.sol").read_text()
        match = src.strip() == flat.strip()
        print(f"VERIFIED: explorer already returns SourceCode "
              f"({len(src)} chars); matches flattened file: {match}")
        return 0
    print("Status: NOT verified yet (empty SourceCode or status check failed).")
    if args.status_only:
        return 1

    source = (HERE / "QuotaPaymaster.flattened.sol").read_text()
    print(f"Flattened source: {len(source)} chars, {source.count(chr(10)) + 1} lines")
    for i in range(1, args.attempts + 1):
        print(f"=== verify attempt {i}/{args.attempts} ===")
        st, resp = post_verify(source)
        if st == 200:
            try:
                d = json.loads(resp)
                if d.get("status") == "1" or "GUID" in str(d.get("result", "")):
                    print("POST accepted; re-checking status in 20s...")
                    time.sleep(20)
                    st2, body2 = get_sourcecode()
                    v2, _ = is_verified(body2)
                    print(f"VERIFIED after re-check: {v2}")
                    return 0 if v2 else 1
            except Exception:
                pass
            print("POST returned 200 but no clear success; stopping attempts.")
            return 1
        if i < args.attempts:
            print(f"Waiting {args.wait}s before next attempt...")
            time.sleep(args.wait)
    print("All verify attempts exhausted without success.")
    return 1

if __name__ == "__main__":
    sys.exit(main())
