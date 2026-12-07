import { useI18n } from "../i18n";
import { ActIcon } from "../wait";

export function Confirm({
  text,
  busy,
  onNo,
  onYes,
}: {
  text: string;
  busy: boolean;
  onNo: () => void;
  onYes: () => void;
}) {
  const { t } = useI18n();
  const title = t("common.confirm");
  return (
    <div className="dlg ask" role="dialog" aria-modal="true" aria-labelledby="confirmTitle" aria-describedby="confirmText">
      <div className="dlg-h"><h2 id="confirmTitle">{title}</h2></div>
      <div className="ask-b">
        <p id="confirmText">{text}</p>
        <div className="ask-acts">
          <button className="act line" id="confirmNo" type="button" aria-label={t("common.closeOf", { name: title })} disabled={busy} onClick={onNo}><i className="ph ph-x" aria-hidden="true" />{t("common.close")}</button>
          <button className="act go" id="confirmYes" type="button" disabled={busy} aria-busy={busy || undefined} onClick={onYes}><ActIcon name="check" busy={busy} />{title}</button>
        </div>
      </div>
    </div>
  );
}
