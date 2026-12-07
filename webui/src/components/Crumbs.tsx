import { useI18n } from "../i18n";

export function Crumbs({
  items,
  onPick,
}: {
  items: { path: string; name: string }[];
  onPick: (path: string) => void;
}) {
  const { t } = useI18n();
  return (
    <nav className="pick-crumbs" aria-label={t("crumbs.path")}>
      <ol>
        {items.map((item, index) => {
          const last = index === items.length - 1;
          return (
            <li key={`${item.path}:${item.name}`}>
              {index ? <i className="ph ph-caret-right" aria-hidden="true" /> : null}
              {last
                ? <span className="crumb on" aria-current="page">{item.name}</span>
                : <button type="button" className="crumb" aria-label={t("drive.openDirOf", { name: item.name })} onClick={() => onPick(item.path)}>{item.name}</button>}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
