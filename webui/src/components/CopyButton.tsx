import { useI18n } from "../i18n";

export function CopyButton({ url, label, copied, onCopy }: {
  url: string;
  label: string;
  copied: string;
  onCopy: (url: string) => void;
}) {
  const { t } = useI18n();
  const done = copied === url;
  const action = done ? t("common.copied") : t("common.copy");
  return (
    <button
      className={`act line${done ? " did" : ""}`}
      type="button"
      aria-label={t("common.actionOf", { action, name: label })}
      onClick={() => onCopy(url)}
    >
      <i className={`ph ph-${done ? "check" : "copy"}`} aria-hidden="true" />
      <span>{action}</span>
    </button>
  );
}
