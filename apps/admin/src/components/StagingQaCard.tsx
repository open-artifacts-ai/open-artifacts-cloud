import { Clock, Copy, ExternalLink, RotateCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  formatStagingLinkTtl,
  mintStagingTestSignup,
  randomStagingTestEmail,
  type StagingTestSignupResult,
  stagingTestSignupErrorText,
} from "../api/beta";
import { useAction } from "../hooks/useAction";

const COPY_RESET_MS = 1800;

function isSafeHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Staging-only QA helper card on the Beta page (open-artifacts-cloud#1176).
 * Design of Record: https://hq.open-artifacts.app/a/yRFQ5MuwMWZ6ezdE (v1).
 * Callers must gate rendering strictly to `env === "staging"`.
 */
export function StagingQaCard() {
  const [email, setEmail] = useState(() => randomStagingTestEmail());
  const [minted, setMinted] = useState<StagingTestSignupResult | null>(null);
  const [ttlLabel, setTtlLabel] = useState("");
  const [expired, setExpired] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const expiryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mintSeq = useRef(0);

  const clearCopyTimer = () => {
    if (copyTimer.current !== null) {
      clearTimeout(copyTimer.current);
      copyTimer.current = null;
    }
  };

  const clearExpiryTimer = () => {
    if (expiryTimer.current !== null) {
      clearTimeout(expiryTimer.current);
      expiryTimer.current = null;
    }
  };

  const markExpired = (seq: number) => {
    if (seq !== mintSeq.current) return;
    clearCopyTimer();
    clearExpiryTimer();
    setMinted(null);
    setTtlLabel("");
    setCopyState("idle");
    setExpired(true);
  };

  useEffect(
    () => () => {
      mintSeq.current += 1;
      if (copyTimer.current !== null) {
        clearTimeout(copyTimer.current);
        copyTimer.current = null;
      }
      if (expiryTimer.current !== null) {
        clearTimeout(expiryTimer.current);
        expiryTimer.current = null;
      }
    },
    [],
  );

  const mint = useAction((targetEmail: string) =>
    mintStagingTestSignup(targetEmail),
  );

  const handleEmailChange = (nextEmail: string) => {
    mintSeq.current += 1;
    clearCopyTimer();
    clearExpiryTimer();
    setEmail(nextEmail);
    setMinted(null);
    setTtlLabel("");
    setExpired(false);
    setCopyState("idle");
  };

  const handleRegen = () => {
    mintSeq.current += 1;
    clearCopyTimer();
    clearExpiryTimer();
    setEmail(randomStagingTestEmail());
    setMinted(null);
    setTtlLabel("");
    setExpired(false);
    setErrorText(null);
    setCopyState("idle");
  };

  const handleSubmit = () => {
    if (mint.isPending) return;
    const nextEmail = email.trim() || randomStagingTestEmail();
    if (nextEmail !== email) setEmail(nextEmail);
    mintSeq.current += 1;
    const seq = mintSeq.current;
    clearCopyTimer();
    clearExpiryTimer();
    setMinted(null);
    setTtlLabel("");
    setCopyState("idle");
    setExpired(false);
    setErrorText(null);
    mint.mutate(nextEmail, {
      onSuccess: (res) => {
        if (seq !== mintSeq.current) return;
        const remainingMs = res.expiresAt - Date.now();
        if (remainingMs <= 0) {
          markExpired(seq);
          return;
        }
        clearCopyTimer();
        clearExpiryTimer();
        setMinted(res);
        setTtlLabel(formatStagingLinkTtl(res.expiresAt));
        setExpired(false);
        setErrorText(null);
        expiryTimer.current = setTimeout(() => {
          if (seq !== mintSeq.current) return;
          expiryTimer.current = null;
          markExpired(seq);
        }, remainingMs);
        if (isSafeHttpUrl(res.url)) {
          window.open(res.url, "_blank", "noopener,noreferrer");
        }
      },
      onError: (err) => {
        if (seq !== mintSeq.current) return;
        clearCopyTimer();
        clearExpiryTimer();
        setMinted(null);
        setTtlLabel("");
        setExpired(false);
        setCopyState("idle");
        setErrorText(stagingTestSignupErrorText(err));
      },
    });
  };

  const handleCopy = async () => {
    const seq = mintSeq.current;
    const target = minted;
    if (!target) return;
    if (Date.now() >= target.expiresAt) {
      markExpired(seq);
      return;
    }
    clearCopyTimer();
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(target.url);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (seq !== mintSeq.current) return;
    if (Date.now() >= target.expiresAt) {
      markExpired(seq);
      return;
    }
    setCopyState(ok ? "copied" : "failed");
    copyTimer.current = setTimeout(() => {
      if (seq !== mintSeq.current) return;
      copyTimer.current = null;
      setCopyState("idle");
    }, COPY_RESET_MS);
  };

  return (
    <section
      className="oa-card oa-qa-card"
      aria-labelledby="qa-heading"
      data-testid="staging-qa-card"
    >
      <div className="qa-card-head">
        <span className="oa-env oa-env-staging-pill">STAGING ONLY</span>
        <h2 id="qa-heading">Staging QA: Sign in as test user</h2>
      </div>
      <p className="qa-card-desc">
        Opens a fresh throwaway signup session on
        signup.open-artifacts-staging.app. Never available in production.
      </p>

      <form
        className="qa-field"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          handleSubmit();
        }}
      >
        <label className="oa-label" htmlFor="qa-email">
          Test user email
        </label>
        <div className="qa-input-row">
          <input
            id="qa-email"
            type="email"
            className="oa-inp oa-inp-mono"
            value={email}
            onChange={(e) => handleEmailChange(e.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
          <button
            type="button"
            className="oa-btn"
            id="qa-regen"
            title="Generate a new throwaway email"
            disabled={mint.isPending}
            onClick={handleRegen}
          >
            <RotateCw size={14} aria-hidden="true" />
            New email
          </button>
        </div>

        <div className="qa-actions">
          <button
            type="submit"
            className="oa-btn oa-btn-pri"
            id="qa-open"
            disabled={mint.isPending}
            aria-busy={mint.isPending ? true : undefined}
          >
            <ExternalLink size={14} aria-hidden="true" />
            Open signup as test user
          </button>
          {minted && (
            <button
              type="button"
              className="oa-btn"
              id="qa-copy"
              onClick={() => void handleCopy()}
            >
              <Copy size={14} aria-hidden="true" />
              <span id="qa-copy-label">
                {copyState === "copied"
                  ? "Copied"
                  : copyState === "failed"
                    ? "Copy failed"
                    : "Copy link"}
              </span>
            </button>
          )}
        </div>

        {minted && (
          <div id="qa-minted" data-testid="staging-qa-minted">
            <p className="qa-minted-note" role="status">
              <strong>
                Link ready for <span id="qa-minted-email">{minted.email}</span>.
              </strong>{" "}
              If a new tab did not open, copy this link and paste it into an
              incognito window.
            </p>
            <div className="oa-snip">
              <code id="qa-url">{minted.url}</code>
            </div>
            <p className="qa-ttl">
              <Clock size={13} aria-hidden="true" />
              {ttlLabel}
            </p>
          </div>
        )}

        {expired && !minted && (
          <p
            className="qa-expired-note"
            role="status"
            data-testid="staging-qa-expired"
          >
            That link expired. Open a new one to try again.
          </p>
        )}

        {errorText && (
          <div
            className="oa-error"
            id="qa-error"
            role="alert"
            data-testid="staging-qa-error"
          >
            <strong>Couldn't create a test signup link.</strong> {errorText}
          </div>
        )}
      </form>
    </section>
  );
}
