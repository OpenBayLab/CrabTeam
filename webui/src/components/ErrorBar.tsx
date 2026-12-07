import { useI18n } from "../i18n";

export function ErrorBar({ text, onClose }: { text: string; onClose: () => void }) {
  const { t } = useI18n();
  return (
    <div id="error" role="alert" hidden={!text}>
      <span id="errorText">{text}</span>
      <button className="act line" id="errorClose" type="button" aria-label={t("common.closeError")} onClick={onClose}><i className="ph ph-x" aria-hidden="true" />{t("common.close")}</button>
    </div>
  );
}
