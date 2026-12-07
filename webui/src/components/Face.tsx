import { colorOf, initial } from "../derive";
import { useI18n } from "../i18n";

export function Face({
  id,
  name,
  size,
  ai,
  onClick,
}: {
  id: string;
  name: string;
  size?: "xs" | "sm" | "md";
  ai?: boolean;
  onClick?: () => void;
}) {
  const { t } = useI18n();
  const className = size ? `face ${size}` : "face";
  const style = { background: colorOf(id) };
  const text = initial(name);
  const label = ai ? t("face.aiLabel", { name }) : name;
  const face = onClick
    ? <button type="button" className={className} style={style} aria-label={t("settings.dmOf", { name: label })} onClick={onClick}>{text}</button>
    : <span className={className} style={style} role="img" aria-label={label}>{text}</span>;
  if (!ai) return face;
  return <span className="ava">{face}<i className="ai" aria-hidden="true">AI</i></span>;
}
