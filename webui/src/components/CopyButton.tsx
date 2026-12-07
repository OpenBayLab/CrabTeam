import { useEffect, useState } from "react";
import { useI18n } from "../i18n";

export function CopyButton({ url, auto = false, label }: { url: string; auto?: boolean; label?: string }) {
  const { t } = useI18n();
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!auto) return;
    navigator.clipboard?.writeText(url).catch(() => undefined);
    setDone(true);
    const timer = window.setTimeout(() => setDone(false), 1000);
    return () => window.clearTimeout(timer);
  }, [url, auto]);
  const action = done ? t("common.copied") : t("common.copy");
  return (
    <button
      className={`act line${done ? " did" : ""}`}
      type="button"
      aria-label={label ? t("common.actionOf", { action, name: label }) : undefined}
      onClick={() => {
        navigator.clipboard?.writeText(url).catch(() => undefined);
        setDone(true);
        window.setTimeout(() => setDone(false), 1000);
      }}
    >
      <i className={`ph ph-${done ? "check" : "copy"}`} aria-hidden="true" />
      <span>{action}</span>
    </button>
  );
}
