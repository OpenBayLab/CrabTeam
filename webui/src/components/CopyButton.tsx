import { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";

export function CopyButton({ url, auto = false, label }: { url: string; auto?: boolean; label?: string }) {
  const { t } = useI18n();
  const [done, setDone] = useState(false);
  const timerRef = useRef(0);
  useEffect(() => () => window.clearTimeout(timerRef.current), []);
  useEffect(() => {
    if (!auto || !navigator.clipboard?.writeText) return;
    let cancelled = false;
    navigator.clipboard.writeText(url).then(() => {
      if (cancelled) return;
      window.clearTimeout(timerRef.current);
      setDone(true);
      timerRef.current = window.setTimeout(() => setDone(false), 1000);
    }).catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [url, auto]);
  const action = done ? t("common.copied") : t("common.copy");
  return (
    <button
      className={`act line${done ? " did" : ""}`}
      type="button"
      aria-label={label ? t("common.actionOf", { action, name: label }) : undefined}
      onClick={() => {
        if (!navigator.clipboard?.writeText) return;
        navigator.clipboard.writeText(url).then(() => {
          window.clearTimeout(timerRef.current);
          setDone(true);
          timerRef.current = window.setTimeout(() => setDone(false), 1000);
        }).catch(() => undefined);
      }}
    >
      <i className={`ph ph-${done ? "check" : "copy"}`} aria-hidden="true" />
      <span>{action}</span>
    </button>
  );
}
