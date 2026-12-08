# SponsorKit — Demo Video Script (≤ 2 minutes, no dead time)

**Format:** screen recording, 1080p, no voiceover needed — on-screen captions carry
the story (add music only if it doesn't drown the captions). Total budget: **120 s**.
Every shot has a hard time cap; if a step takes longer live, cut to the receipt —
never show a loading spinner for more than 2 s.
**Record against:** the live frontend — deployed URL https://spiffy-marshmallow-932434.netlify.app
(or, until then, local dev server `http://localhost:5173` — `cd frontend && npm run dev`).
The bundler (Alto) must be running and the paymaster funded before recording.
Account B for the recording: EOA `0xe45A6C470E5f9599e51EB9B515E78eCd94980477`, smart account `0x5aDfA1689723E9846Ecd76EAdD09c5Ea0f12B753` (0 PHRS).

> **Recorded 2026-12-08:** the video at https://sponsorkit-demo.dedek21.workers.dev/demo.mp4
> (119.97 s) was cut from a second live run with a FRESH demo Account B — EOA
> `0x0Cd4ad2D479dC20a5893f5A55B7f923c39c10716`, smart account
> `0xE4febaE3adC432982357D0FE7911d0Cf9e609B5B` (0 PHRS) — because the proof
> Account B above was already 3/3 quota-used. Runner: `proof/demo-run.mjs`
> (copy of `run-proof.mjs`, public Worker bundler). Frames are real
> headless-browser captures (Playwright chromium) of the live frontend and
> the PharosScan pages for the demo run's hashes, captioned on screen.
> All demo-run hashes are in `proof/demo-run-hashes.json` and
> `SUBMISSION_PROOF.md` §12 — verify the video's hashes against THAT file,
> not `proof-hashes.json` (which holds the run-7 proof hashes for the
> assigned Account B above).

## Shot list

| # | Time | Shot (what the viewer sees) | Caption / action | Ends when |
|---|---|---|---|---|
| 1 | 0:00–0:12 | **Dashboard, BEFORE.** Quota panel: Account B `0 PHRS`, status `Not activated`, quota `0/3 used today`. Wallet panel shows B's balance 0 PHRS / 3 USDC (in smart account). | Caption: "Account B holds 0 PHRS. It cannot pay gas." Mouse hovers the `Not activated` badge. | 12 s — cut, don't linger. |
| 2 | 0:12–0:30 | **Activation (Account A).** Switch wallet to Account A (sponsor). Click **Activate Account B**. One tx confirms — show the toast + explorer link. Dashboard flips: B status `Activated`, quota `0/3`. | Caption: "One paid activation by the sponsor unlocks gasless use." Show the activation tx hash on screen for 3 s. | Activation receipt visible. |
| 3 | 0:30–0:55 | **Gasless tx #1.** Switch back to Account B. Click **Send 1 USDC (gasless)**. No gas prompt appears — that absence IS the demo; hold the frame on the "no wallet gas popup" for a beat. Receipt appears: UserOp hash + bundle tx + explorer link. | Caption: "No gas prompt. The paymaster pays." Click the explorer link — explorer shows the tx, paymaster in the UserOp, B's balance still 0 PHRS. | Receipt + explorer tab open. |
| 4 | 0:55–1:20 | **Quota counter ticks.** Send tx #2, then tx #3 (same button, fast cuts — 5 s each, receipts stacked). Quota panel ticks live: `1/3 → 2/3 → 3/3`, `remainingTx 0`. | Caption: "3 sponsored txs. Quota: 3/3." Show the `Sponsored` event on the explorer for tx #3. | Counter shows 3/3. |
| 5 | 1:20–1:45 | **4th attempt REJECTED.** Click **Send 1 USDC** a 4th time. Immediate red error banner: `QuotaExceeded — 3/3 used today` (exact revert reason visible, no spinner). Quota panel unchanged: still 3/3, no new tx. | Caption: "4th attempt: rejected on-chain. The sponsor can't be drained." Hold the error banner 5 s so the reason is readable. | Rejection banner readable on screen. |
| 6 | 1:45–2:00 | **Balances, AFTER.** Dashboard balances panel: Account B EOA `0 PHRS`, smart account `0 PHRS`, USDC `0` (3 sent) — and the paymaster's `spentToday` / remaining global budget visible. Final frame: repo URL + "SponsorKit — activate once, run gasless." | Caption: "Account B still holds 0 PHRS. Gasless, with limits." End card: repo + Track 1. | 2:00 hard stop. |

## Recording checklist (before pressing record)

- [ ] Fresh 24h window for Account B (quota 0/3 at shot 1 — if B already used quota today, use a fresh Account B and update the address in this script + SUBMISSION_PROOF.md).
- [ ] Paymaster deposit funded (≥ 0.05 PHRS) and policy = 3 tx/user/day (check the dashboard's policy readout).
- [ ] B's smart account holds exactly 3 testnet USDC (for the USDC variant; if USDC is unavailable, use DemoTarget `increment()` and change shot 3's caption to "Counter +1, gasless").
- [ ] Bundler reachable from the frontend; explorer links open.
- [ ] Close all unrelated tabs/notifications; hide bookmarks bar; zoom 100%.
- [ ] Record each shot separately and splice — a clean cut beats a 20 s wait for a block.
- [ ] After recording, verify every tx hash shown on screen against `proof/proof-hashes.json` — the video must show the same hashes as SUBMISSION_PROOF.md, not a different practice run.

## If something goes wrong live

- Activation tx slow: cut to the already-confirmed receipt (record shot 2 after the tx confirms, then narrate over the receipt).
- Bundler hiccup: do NOT fake the rejection — re-record shot 5; a fabricated error banner invalidates the submission.
- USDC variant blocked (Account A has no testnet USDC): switch all three sends to DemoTarget `increment()` and note it in the video description + SUBMISSION_PROOF.md §6.

## Deliverable

- One video/GIF ≤ 2 min, file or link recorded in SUBMISSION_PROOF.md header.
- **DONE 2026-12-08:** https://sponsorkit-demo.dedek21.workers.dev/demo.mp4
  (119.97 s, MP4 1280×950, 1.4 MB, hosted on Cloudflare Workers + KV).
  Headless-browser captures (Playwright chromium via a local egress-proxy
  relay — the VM's proxy MITMs TLS, so plain headless Chrome cannot reach
  the public web) + ffmpeg assembly. See `SUBMISSION_PROOF.md` §12 for the
  demo run's hashes.
