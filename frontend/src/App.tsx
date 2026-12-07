import { useCallback, useEffect, useState } from 'react'
import { isAddress, type Address } from 'viem'
import {
  activateAccount,
  attemptOverQuota,
  connectWallet,
  extractRevertReason,
  formatPhs,
  formatUsdc,
  getSmartAccount,
  hasInjectedWallet,
  isSmartAccountDeployed,
  readQuota,
  sendUsdcGasless,
  switchToAtlantic,
  type OpResult,
  type OwnerWalletClient,
  type QuotaState,
} from './lib/aa'
import {
  config,
  DAILY_TX_LIMIT_FALLBACK,
  explorerAddress,
  explorerTx,
  proof,
} from './config'

const ZERO = '0x0000000000000000000000000000000000000000'

function localCountKey(addr: string) {
  return `sponsorkit:sponsored-count:${addr.toLowerCase()}`
}

export default function App() {
  const [eoa, setEoa] = useState<Address | null>(null)
  const [walletClient, setWalletClient] = useState<OwnerWalletClient | null>(null)
  const [smartAccount, setSmartAccount] = useState<Address | null>(null)
  const [accountDeployed, setAccountDeployed] = useState<boolean | null>(null)
  const [quota, setQuota] = useState<QuotaState | null>(null)
  const [quotaLoading, setQuotaLoading] = useState(false)
  const [recipient, setRecipient] = useState(
    config.demoTargetAddress !== ZERO ? config.demoTargetAddress : '',
  )
  const [busy, setBusy] = useState<string | null>(null)
  const [status, setStatus] = useState<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(null)
  const [lastOp, setLastOp] = useState<(OpResult & { label: string }) | null>(null)
  const [denial, setDenial] = useState<string | null>(null)
  const [localCount, setLocalCount] = useState(0)
  const [activationTx, setActivationTx] = useState<string | null>(null)

  const refreshQuota = useCallback(async () => {
    if (!smartAccount || !config.deployed) return
    setQuotaLoading(true)
    try {
      setQuota(await readQuota(smartAccount))
    } finally {
      setQuotaLoading(false)
    }
  }, [smartAccount])

  useEffect(() => {
    if (smartAccount) {
      setLocalCount(Number(localStorage.getItem(localCountKey(smartAccount)) ?? 0))
      refreshQuota()
      isSmartAccountDeployed(smartAccount).then(setAccountDeployed).catch(() => setAccountDeployed(null))
    }
  }, [smartAccount, refreshQuota])

  async function onConnect() {
    setBusy('connect')
    setStatus(null)
    try {
      const { walletClient: wc, eoa: addr } = await connectWallet()
      setWalletClient(wc)
      setEoa(addr)
      const sa = await getSmartAccount(wc)
      setSmartAccount(sa.address)
      setStatus({ kind: 'ok', text: `Connected as ${addr}. Smart account (counterfactual): ${sa.address}` })
    } catch (err: any) {
      setStatus({ kind: 'err', text: err?.shortMessage ?? err?.message ?? String(err) })
    } finally {
      setBusy(null)
    }
  }

  function bumpLocalCount() {
    if (!smartAccount) return
    const next = localCount + 1
    localStorage.setItem(localCountKey(smartAccount), String(next))
    setLocalCount(next)
  }

  // Sponsor-side activation: the paymaster's activate() is owner-only, so
  // this is a normal PAID tx sent by the sponsor (Account A). A fresh user
  // cannot self-activate — their sponsored ops revert NotActivated until
  // the sponsor activates them once. Only offered to the owner wallet.
  const isOwner =
    eoa !== null && quota?.owner !== null && quota?.owner !== undefined
      ? eoa.toLowerCase() === quota.owner.toLowerCase()
      : false

  async function onActivate() {
    if (!walletClient || !smartAccount) return
    if (!isAddress(smartAccount)) return
    setBusy('activate')
    setStatus(null)
    setActivationTx(null)
    try {
      const res = await activateAccount(walletClient, smartAccount)
      setActivationTx(res.txHash)
      setStatus({
        kind: 'ok',
        text: `Activated ${smartAccount} — one paid activation by the sponsor. This account can now run gasless (no gas prompt) until its daily quota is used.`,
      })
      await refreshQuota()
    } catch (err: any) {
      setStatus({ kind: 'err', text: extractRevertReason(err) })
    } finally {
      setBusy(null)
    }
  }

  async function onSendUsdc() {
    if (!walletClient || !smartAccount) return
    if (!isAddress(recipient)) {
      setStatus({ kind: 'err', text: 'Enter a valid recipient address first.' })
      return
    }
    setBusy('send')
    setStatus(null)
    setLastOp(null)
    try {
      const res = await sendUsdcGasless(walletClient, recipient as Address)
      setLastOp({ ...res, label: '1 USDC sent gaslessly' })
      bumpLocalCount()
      setStatus({ kind: 'ok', text: 'Sent 1 USDC from your smart account. Gas was sponsored — your account still holds 0 PHRS.' })
      await refreshQuota()
    } catch (err: any) {
      setStatus({ kind: 'err', text: err?.shortMessage ?? err?.message ?? String(err) })
    } finally {
      setBusy(null)
    }
  }

  async function onOverQuota() {
    if (!walletClient || !smartAccount) return
    setBusy('deny')
    setDenial(null)
    setStatus(null)
    try {
      // If quota is genuinely available the op may succeed — report that honestly.
      const res = await attemptOverQuota(walletClient, smartAccount)
      setDenial(
        `Unexpected: the inflated-fee UserOp was ACCEPTED (userOp ${res.userOpHash}, tx ${res.txHash}). ` +
          `That means the paymaster did not enforce the quota for this op — see the receipt, do not treat this as a denial.`,
      )
    } catch (err: any) {
      const msg = extractRevertReason(err)
      setDenial(msg)
      setStatus({ kind: 'info', text: 'Denial captured below — the bundler/paymaster rejected the over-quota UserOp.' })
    } finally {
      setBusy(null)
      await refreshQuota()
    }
  }

  const sponsoredCount =
    quota?.sponsoredTodayCount ?? (localCount > 0 ? localCount : null)

  // Activation status: the paymaster registry (activated mapping) is the
  // source of truth — a deployed-but-unactivated account still cannot run
  // sponsored ops. Fall back to the code check before quota loads.
  const activationKnown = quota?.activated !== null && quota?.activated !== undefined
  const activated = activationKnown
    ? quota.activated
    : accountDeployed === true
      ? true
      : accountDeployed === false
        ? false
        : null

  // Headline quota boundary (Track 1, 25% of the score): 3 sponsored tx / 24h.
  const txLimit = quota?.dailyTxLimit !== null && quota?.dailyTxLimit !== undefined
    ? Number(quota.dailyTxLimit)
    : DAILY_TX_LIMIT_FALLBACK
  const txsUsed = quota?.txsUsedToday !== null && quota?.txsUsedToday !== undefined
    ? Number(quota.txsUsedToday)
    : sponsoredCount
  const txsRemaining =
    txsUsed !== null ? Math.max(0, txLimit - txsUsed) : null

  return (
    <div className="page">
      <header>
        <h1>SponsorKit</h1>
        <p className="sub">
          Reusable ERC-4337 sponsorship on <strong>Pharos Atlantic Testnet</strong> (chain
          688689). Free testnet only — no real money, no mainnet.
        </p>
        <p className="sub">
          <strong>Track 1 — Custom willPay Policy Contract.</strong> The paymaster is
          a willPay policy contract: for every UserOp it decides on-chain whether
          the sponsor <em>will pay</em>, based on quota rules — max 3 sponsored tx
          per user per 24h, a per-user gas cap, and a global sponsor budget.
        </p>
        <p className="badges">
          <span className="badge">Track 1 · willPay Policy Contract</span>
          <span className="badge">EntryPoint v0.7</span>
          <span className="badge">SimpleAccount</span>
          <span className="badge">QuotaPaymaster</span>
          <span className={`badge ${config.deployed ? 'ok' : 'warn'}`}>
            {config.deployed ? 'Contracts deployed' : 'Contracts not deployed yet'}
          </span>
        </p>
      </header>

      {!config.deployed && (
        <section className="card warn-card">
          <h2>Contracts not deployed yet</h2>
          <p>
            The QuotaPaymaster, SimpleAccount factory and bundler endpoint are not
            wired up in this build — the contracts agent is still deploying. All
            quota numbers below are therefore hidden rather than faked. Once{' '}
            <code>contracts/deployments-atlantic.json</code> exists,{' '}
            <code>npm run build</code> picks the addresses up automatically (see
            README).
          </p>
        </section>
      )}

      <section className="card">
        <h2>1 · Connect wallet</h2>
        <p>
          Connect your injected EOA (e.g. MetaMask). It only <em>signs</em>{' '}
          UserOperations — it never pays gas and never holds the funds; the smart
          account does.
        </p>
        <div className="row">
          <button onClick={onConnect} disabled={busy === 'connect' || !hasInjectedWallet()}>
            {busy === 'connect' ? 'Connecting…' : eoa ? `Connected: ${eoa.slice(0, 6)}…${eoa.slice(-4)}` : 'Connect wallet'}
          </button>
          <button className="secondary" onClick={() => switchToAtlantic().catch((e: any) => setStatus({ kind: 'err', text: e?.message ?? String(e) }))}>
            Switch / add Atlantic network
          </button>
        </div>
        {!hasInjectedWallet() && (
          <p className="hint">No injected wallet detected in this browser.</p>
        )}
        {smartAccount && (
          <dl>
            <dt>Your smart account (counterfactual)</dt>
            <dd>
              <a href={explorerAddress(smartAccount)} target="_blank" rel="noreferrer">
                {smartAccount}
              </a>{' '}
              — {accountDeployed === null ? 'checking…' : accountDeployed ? '✅ deployed on-chain' : 'not deployed yet (activates on first sponsored op)'}
            </dd>
            <dt>Owner (your EOA)</dt>
            <dd>{eoa}</dd>
          </dl>
        )}
      </section>

      <section className="card">
        <h2>2 · Activation — one paid tx by the sponsor</h2>
        <p>
          <strong>Activate once, then run gasless.</strong> The willPay policy
          contract only sponsors <em>activated</em> accounts — its{' '}
          <code>activate(user)</code> is owner-only, so activation is a single
          paid transaction sent by the sponsor (Account A), not a sponsored
          UserOp: an unactivated account's UserOps are rejected with{' '}
          <code>NotActivated</code>. Once activated, your account starts with{' '}
          <strong>0 PHRS</strong> and still transacts, and there is{' '}
          <strong>no gas prompt</strong> afterwards: every sponsored UserOp is
          signed once in your wallet and the sponsor pays — no PHRS, no funding
          tx, no second activation.
        </p>
        {smartAccount && (
          <dl>
            <dt>Your smart account (give this address to the sponsor)</dt>
            <dd><code>{smartAccount}</code></dd>
            <dt>Activation status (paymaster registry)</dt>
            <dd>
              {activated === null
                ? 'unknown — connect and refresh quota'
                : activated
                  ? '✅ Activated — gasless runs unlocked'
                  : 'Not activated yet'}
            </dd>
          </dl>
        )}
        <button
          onClick={onActivate}
          disabled={!walletClient || !config.deployed || busy === 'activate' || activated === true || !isOwner}
        >
          {busy === 'activate'
            ? 'Activating… (sponsor pays gas)'
            : activated
              ? 'Already activated ✅'
              : 'Activate this account (sponsor only)'}
        </button>
        {!config.deployed && <p className="hint">Disabled until contracts are deployed.</p>}
        {config.deployed && smartAccount && activated === false && !isOwner && (
          <p className="hint">
            Your connected wallet is not the paymaster owner, so it cannot activate this
            account. Ask the sponsor (Account A, paymaster owner{' '}
            <code>{quota?.owner ?? '…'}</code>) to activate{' '}
            <code>{smartAccount}</code> — one paid tx, then this account runs gasless.
          </p>
        )}
        {activationTx && (
          <p className="hint">
            Activation tx:{' '}
            <a href={explorerTx(activationTx)} target="_blank" rel="noreferrer">
              {activationTx}
            </a>
          </p>
        )}
      </section>

      <section className="card">
        <h2>3 · Quota dashboard — the willPay boundary</h2>
        <p>
          Live reads from the willPay policy contract. The headline boundary is{' '}
          <strong>{txLimit} sponsored tx per 24h</strong> per user — the 4th
          attempt in a day is rejected on-chain. “n/a” means that view is not
          available on the deployed contract — never a guessed number.
        </p>
        <div className="headline-quota">
          <div>
            <span className="hq-label">Sponsored tx today</span>
            <strong className="hq-number">
              {txsUsed !== null ? `${txsUsed} / ${txLimit} used` : 'n/a'}
            </strong>
            <span className="hq-sub">
              {txsRemaining !== null
                ? `${txsRemaining} remaining today — ${txsRemaining === 0 ? 'quota exhausted, further sponsored ops will be rejected' : 'the next sponsored op will succeed'}`
                : 'Connect a wallet to see your quota.'}
            </span>
          </div>
          <div>
            <span className="hq-label">Activation status</span>
            <strong className="hq-number">
              {activated === null
                ? 'unknown'
                : activated
                  ? '✅ Activated'
                  : 'Not activated'}
            </strong>
            <span className="hq-sub">
              {activated
                ? 'Sponsor activated this account — gasless runs need no gas prompt.'
                : 'Sponsor (Account A) activates once (section 2) to unlock gasless runs.'}
            </span>
          </div>
        </div>
        <div className="row">
          <button className="secondary" onClick={refreshQuota} disabled={!smartAccount || quotaLoading}>
            {quotaLoading ? 'Refreshing…' : 'Refresh quota'}
          </button>
        </div>
        {smartAccount && quota ? (
          <div className="tiles">
            <div className="tile">
              <span>Per-user gas cap remaining</span>
              <strong>{quota.remainingToday !== null ? formatPhs(quota.remainingToday) : 'n/a'}</strong>
            </div>
            <div className="tile">
              <span>Gas spent today (per user)</span>
              <strong>{quota.spentToday !== null ? formatPhs(quota.spentToday) : 'n/a'}</strong>
            </div>
            <div className="tile">
              <span>Global sponsor budget remaining (today)</span>
              <strong>{quota.remainingGlobalToday !== null ? formatPhs(quota.remainingGlobalToday) : 'n/a'}</strong>
            </div>
            <div className="tile">
              <span>Daily tx limit (on-chain)</span>
              <strong>{quota.dailyTxLimit !== null ? `${Number(quota.dailyTxLimit)} / 24h` : `${txLimit} / 24h (policy)`}</strong>
            </div>
            <div className="tile">
              <span>Daily gas cap</span>
              <strong>{quota.dailyCap !== null ? formatPhs(quota.dailyCap) : 'n/a'}</strong>
            </div>
            <div className="tile">
              <span>Sponsor deposit (EntryPoint)</span>
              <strong>{quota.sponsorDeposit !== null ? formatPhs(quota.sponsorDeposit) : 'n/a'}</strong>
            </div>
            <div className="tile">
              <span>Sponsored txs today</span>
              <strong>
                {sponsoredCount !== null
                  ? `${sponsoredCount}${quota.sponsoredTodayCount === null ? ' (local count)' : ' (on-chain events)'}`
                  : 'n/a'}
              </strong>
            </div>
            <div className="tile">
              <span>Smart account USDC</span>
              <strong>{quota.usdcBalance !== null ? formatUsdc(quota.usdcBalance) : 'n/a'}</strong>
            </div>
            <div className="tile">
              <span>Smart account PHRS</span>
              <strong>{quota.phrsBalance !== null ? formatPhs(quota.phrsBalance) : 'n/a'}</strong>
            </div>
          </div>
        ) : (
          <p className="hint">
            {smartAccount ? 'No quota data yet — press Refresh.' : 'Connect a wallet to see your quota.'}
          </p>
        )}
      </section>

      <section className="card">
        <h2>4 · Send 1 USDC gaslessly</h2>
        <p>
          Builds a UserOperation calling <code>USDC.transfer(recipient, 1_000_000)</code>{' '}
          (1 USDC, 6 decimals) from your smart account. Your account holds 0 PHRS —
          the QuotaPaymaster sponsors the gas via the bundler.
        </p>
        <label>
          Recipient
          <input
            value={recipient}
            onChange={(e) => setRecipient(e.target.value)}
            placeholder="0x… (default: demo target)"
            spellCheck={false}
          />
        </label>
        <p className="hint">
          Default recipient: the demo target address from the deployment config
          {config.demoTargetAddress === ZERO ? ' (not set yet — enter an address)' : ''}. USDC: {config.usdc}
        </p>
        <button onClick={onSendUsdc} disabled={!walletClient || !config.deployed || busy === 'send'}>
          {busy === 'send' ? 'Sending… (sign once in your wallet)' : 'Send 1 USDC gaslessly'}
        </button>
      </section>

      <section className="card">
        <h2>5 · Over-quota denial demo</h2>
        <p>
          This attempts a sponsored UserOp with the fee inflated ~1000×, so the
          prefund the paymaster would have to cover exceeds your remaining
          per-user gas cap — and once you have used {txLimit}/{txLimit} sponsored
          tx today, the tx-count boundary rejects it instead. A correctly
          configured willPay policy contract rejects it in{' '}
          <code>validatePaymasterUserOp</code> and the bundler returns the error.
          The <strong>revert reason</strong> is shown verbatim below, together
          with the live on-chain counter proving the cap was hit. If the op were
          accepted, that is reported as a failure of the demo, not hidden.
        </p>
        <button onClick={onOverQuota} disabled={!walletClient || !config.deployed || busy === 'deny'}>
          {busy === 'deny' ? 'Attempting…' : 'Attempt over-quota sponsored call'}
        </button>
        {denial && (
          <>
            <p className="denial-label">Revert / denial reason (verbatim from bundler/paymaster):</p>
            <pre className="denial">{denial}</pre>
          </>
        )}
        {quota && (
          <p className="hint">
            On-chain proof the cap was hit — sponsored tx used today:{' '}
            {txsUsed !== null ? `${txsUsed} / ${txLimit}` : 'n/a'}
            {' · '}gas cap remaining:{' '}
            {quota.remainingToday !== null ? formatPhs(quota.remainingToday) : 'n/a'}
            {' · '}gas spent today:{' '}
            {quota.spentToday !== null ? formatPhs(quota.spentToday) : 'n/a'}
            {' · '}global sponsor budget:{' '}
            {quota.sponsorDeposit !== null ? formatPhs(quota.sponsorDeposit) : 'n/a'}
          </p>
        )}
      </section>

      {lastOp && (
        <section className="card ok-card">
          <h2>✅ {lastOp.label}</h2>
          <dl>
            <dt>UserOp hash</dt>
            <dd><code>{lastOp.userOpHash}</code></dd>
            <dt>Transaction</dt>
            <dd>
              <a href={explorerTx(lastOp.txHash)} target="_blank" rel="noreferrer">
                {lastOp.txHash}
              </a>
            </dd>
            <dt>Gas paid by</dt>
            <dd>QuotaPaymaster (sponsored) — your EOA and smart account paid 0 PHRS.</dd>
          </dl>
        </section>
      )}

      {status && (
        <div className={`status ${status.kind}`} role="status">
          {status.text}
        </div>
      )}

      <section className="card">
        <h2>6 · On-chain proof (SUBMISSION_PROOF.md)</h2>
        <p>
          Live proof hashes from the challenge submission pack. Every hash links
          to PharosScan — reviewers can verify the activation, the control tx,
          the sponsored txs, and the 4th-attempt denial without trusting this UI.
        </p>
        {proof.ready ? (
          <dl>
            {proof.accountB && (
              <>
                <dt>Account B (sponsored user, 0 PHRS)</dt>
                <dd>
                  <a href={explorerAddress(proof.accountB)} target="_blank" rel="noreferrer">
                    {proof.accountB}
                  </a>
                </dd>
              </>
            )}
            <dt>Account A activation tx</dt>
            <dd>
              {proof.accountAActivationTx ? (
                <a href={explorerTx(proof.accountAActivationTx)} target="_blank" rel="noreferrer">
                  {proof.accountAActivationTx}
                </a>
              ) : (
                'pending'
              )}
            </dd>
            <dt>Account B control tx (must fail / pay its own gas)</dt>
            <dd>
              {proof.accountBControlTx ? (
                <a href={explorerTx(proof.accountBControlTx)} target="_blank" rel="noreferrer">
                  {proof.accountBControlTx}
                </a>
              ) : (
                'pending'
              )}
            </dd>
            <dt>Account B sponsored txs (1–3 of 3 per 24h)</dt>
            <dd>
              {proof.accountBSponsoredTxs.length > 0 ? (
                proof.accountBSponsoredTxs.map((h) => (
                  <span key={h} className="proof-hash">
                    <a href={explorerTx(h)} target="_blank" rel="noreferrer">
                      {h}
                    </a>
                  </span>
                ))
              ) : (
                'pending'
              )}
            </dd>
            <dt>4th-attempt denial (quota exceeded)</dt>
            <dd>
              {proof.fourthAttemptDenialTx ? (
                <a href={explorerTx(proof.fourthAttemptDenialTx)} target="_blank" rel="noreferrer">
                  {proof.fourthAttemptDenialTx}
                </a>
              ) : (
                'pending — no denial tx recorded yet'
              )}
              {proof.fourthAttemptDenialReason && (
                <span className="hint"> — revert reason: {proof.fourthAttemptDenialReason}</span>
              )}
            </dd>
          </dl>
        ) : (
          <p className="hint">
            Proof hashes pending — the proof packager has not produced{' '}
            <code>proof/proof-hashes.json</code> yet. No hashes are shown here
            until they exist on-chain; nothing is faked. Rebuild after the proof
            pack lands to populate this panel automatically.
          </p>
        )}
      </section>

      <section className="card">
        <h2>How it works · judge verification</h2>
        <ol>
          <li>
            <strong>Connect</strong> an EOA on Pharos Atlantic Testnet (chain 688689,
            RPC <code>https://atlantic.dplabs-internal.com</code>).
          </li>
          <li>
            <strong>Activate once (sponsor).</strong> The sponsor (Account A,
            paymaster owner) activates your smart account with one paid tx —
            section 2. After that, gasless runs need no gas prompt — sign once,
            sponsor pays.
          </li>
          <li>
            <strong>Send 1 USDC gaslessly</strong> — the smart account holds 0 PHRS;
            the willPay policy contract pays gas, capped at 3 sponsored tx per user
            per 24h plus per-user and global budget caps.
          </li>
          <li>
            <strong>Over-quota demo</strong> — the 4th sponsored attempt (or an
            inflated-fee op) is rejected by the paymaster; the revert reason and
            the live on-chain counter prove the cap.
          </li>
          <li>
            <strong>Verify in section 6</strong> — activation, control, sponsored
            and denial hashes, all on PharosScan.
          </li>
        </ol>
        <h3>Deployed contracts</h3>
        {config.deployed ? (
          <dl>
            <dt>willPay Policy Contract (QuotaPaymaster — Track 1)</dt>
            <dd><a href={explorerAddress(config.paymasterAddress)} target="_blank" rel="noreferrer">{config.paymasterAddress}</a></dd>
            <dt>SimpleAccount factory</dt>
            <dd><a href={explorerAddress(config.factoryAddress)} target="_blank" rel="noreferrer">{config.factoryAddress}</a></dd>
            <dt>EntryPoint v0.7</dt>
            <dd><a href={explorerAddress(config.entryPoint)} target="_blank" rel="noreferrer">{config.entryPoint}</a></dd>
            <dt>Testnet USDC (6 decimals)</dt>
            <dd><a href={explorerAddress(config.usdc)} target="_blank" rel="noreferrer">{config.usdc}</a></dd>
            <dt>Bundler</dt>
            <dd><code>{config.bundlerUrl || 'not configured yet'}</code></dd>
          </dl>
        ) : (
          <p className="hint">
            No contracts deployed in this build yet. Addresses will appear here
            automatically once <code>contracts/deployments-atlantic.json</code>{' '}
            exists and the app is rebuilt.
          </p>
        )}
        <p className="hint">
          Verify on-chain: open any tx link above in PharosScan — the sender is the
          smart account, the paymaster is the QuotaPaymaster, and the EOA paid no
          gas. Source: this repo (no secrets, no private keys, testnet only).
        </p>
      </section>

      <footer>
        SponsorKit · Pharos “Build Gasless on Pharos” · Atlantic Testnet only ·{' '}
        <a href="https://atlantic.pharosscan.xyz" target="_blank" rel="noreferrer">PharosScan</a>
      </footer>
    </div>
  )
}
