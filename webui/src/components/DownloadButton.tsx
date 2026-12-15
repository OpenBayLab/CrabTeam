import { useRef, useState } from "react";
import { useI18n } from "../i18n";
import { useDelayed } from "../wait";

export function DownloadButton({
  className,
  iconOnly,
  label,
  onDownload,
  onError,
}: {
  className: string;
  iconOnly?: boolean;
  label?: string;
  onDownload: () => Promise<void>;
  onError: (err: unknown) => void;
}) {
  const { t } = useI18n();
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const spin = useDelayed(busy);
  const action = done ? t("common.downloaded") : t("common.download");
  const icon = done ? "check" : spin ? "circle-notch spin" : "download-simple";
  const ariaLabel = label ? t("common.actionOf", { action, name: label }) : action;
  return (
    <button
      className={`${className}${done ? " did" : ""}`}
      type="button"
      aria-label={ariaLabel}
      data-tip={iconOnly ? ariaLabel : undefined}
      aria-busy={busy || undefined}
      disabled={busy}
      onClick={(ev) => {
        ev.stopPropagation();
        if (lock.current) return;
        lock.current = true;
        setBusy(true);
        onDownload().then(() => {
          setBusy(false);
          setDone(true);
          window.setTimeout(() => {
            setDone(false);
            lock.current = false;
          }, 1000);
        }).catch((err: unknown) => {
          setBusy(false);
          lock.current = false;
          onError(err);
        });
      }}
    >
      <i className={`ph ph-${icon}`} aria-hidden="true" />
      {iconOnly ? null : t("common.download")}
    </button>
  );
}
