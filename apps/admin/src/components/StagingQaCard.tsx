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
  const [errorText, setErrorText] = useState<string | null>(null);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearCopyTimer = () => {
    if (copyTimer.current !== null) {
      clearTimeout(copyTimer.current);
      copyTimer.current = null;
    }
  };

  useEffect(
    () => () => {
      if (copyTimer.current !== null) {
        clearTimeout(copyTimer.current);
        copyTimer.current = null;
      }
    },
    [],
  );

  const mint = useAction((targetEmail: string) =>
    mintStagingTestSignup(targetEmail),
  );

  const handleRegen = () => {
    clearCopyTimer();
    setEmail(randomStagingTestEmail());
    setMinted(null);
    setTtlLabel("");
    setErrorText(null);
    setCopyState("idle");
  };

  const handleSubmit = () => {
    if (mint.isPending) return;
    const nextEmail = email.trim() || randomStagingTestEmail();
    if (nextEmail !== email) setEmail(nextEmail);
    clearCopyTimer();
    setCopyState("idle");
    setErrorText(null);
    mint.mutate(nextEmail, {
      onSuccess: (res) => {
        setMinted(res);
        setTtlLabel(formatStagingLinkTtl(res.expiresAt));
        setErrorText(null);
        if (isSafeHttpUrl(res.url)) {
          window.open(res.url, "_blank", "noopener,noreferrer");
        }
      },
      onError: (err) => {
        setMinted(null);
        setTtlLabel("");
        setErrorText(stagingTestSignupErrorText(err));
      },
    });
  };

  const handleCopy = async () => {
    if (!minted) return;
    clearCopyTimer();
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(minted.url);
        ok = true;
      }
    } catch {
      ok = false;
    }
    setCopyState(ok ? "copied" : "failed");
    copyTimer.current = setTimeout(() => {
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
            onChange={(e) => setEmail(e.target.value)}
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
