import { useEffect, useRef, useState } from "react";
import { downloadUrl, driveFileUrl, listDrive } from "../api";
import { memberBy, sizeText } from "../derive";
import { useI18n, type TranslateFn } from "../i18n";
import type { DriveEntry, Team } from "../types";
import { Wait } from "../wait";
import { Crumbs } from "./Crumbs";
import { DownloadButton } from "./DownloadButton";

function icon(entry: DriveEntry): string {
  if (entry.kind === "dir") return "folder";
  const ext = (entry.name.split(".").pop() || "").toLowerCase();
  if (["png", "jpg", "jpeg", "gif", "webp"].includes(ext)) return "file-image";
  if (["xls", "xlsx", "csv"].includes(ext)) return "file-xls";
  if (["ppt", "pptx"].includes(ext)) return "file-ppt";
  if (["doc", "docx"].includes(ext)) return "file-doc";
  return "file";
}

function meta(team: Team, entry: DriveEntry, t: TranslateFn): string {
  if (entry.kind === "dir") return t("drive.folder");
  const bits = [entry.size != null ? sizeText(entry.size) : ""];
  const uploader = entry.source?.uploader ? memberBy(team, entry.source.uploader) : null;
  bits.push(uploader ? t("drive.curatedFrom", { name: uploader.display_name }) : t("drive.curated"));
  return bits.filter(Boolean).join(" · ");
}

export function DriveTab({
  team,
  revision,
  onError,
}: {
  team: Team;
  revision: number;
  onError: (err: unknown) => void;
}) {
  const { t } = useI18n();
  const [path, setPath] = useState<string[]>([]);
  const [entries, setEntries] = useState<DriveEntry[] | null>(null);
  const report = useRef(onError);
  report.current = onError;
  const place = useRef({ team: team.team_id, path: "" });
  const joined = path.join("/");

  useEffect(() => {
    setPath([]);
  }, [team.team_id]);

  useEffect(() => {
    let stop = false;
    const moved = place.current.team !== team.team_id || place.current.path !== joined;
    place.current = { team: team.team_id, path: joined };
    if (moved) setEntries(null);
    listDrive(team.team_id, joined).then((data) => {
      if (!stop) setEntries(data.entries || []);
    }).catch((err: unknown) => {
      if (stop) return;
      report.current(err);
      setEntries((prev) => prev ?? []);
    });
    return () => { stop = true; };
  }, [team.team_id, joined, revision]);

  function enter(next: string[]) {
    setEntries(null);
    setPath(next);
  }

  if (entries && !entries.length && !path.length) {
    return (
      <div className="tab-pad">
        <div className="pj-empty"><i className="ph ph-hard-drives" aria-hidden="true" /><b>{t("drive.emptyTitle")}</b><p>{t("drive.emptyDesc")}</p></div>
      </div>
    );
  }

  const trail = [{ path: "", name: t("drive.rootName") }].concat(path.map((name, index) => ({
    path: path.slice(0, index + 1).join("/"),
    name,
  })));

  return (
    <div className="tab-pad" aria-busy={entries == null || undefined}>
      {path.length ? <Crumbs items={trail} onPick={(next) => enter(next.split("/").filter(Boolean))} /> : null}
      {entries == null ? <Wait on /> : entries.length ? (
        <ul className="rows">
          {entries.map((entry) => entry.kind === "dir" ? (
            <li key={entry.path}>
              <button type="button" className="drive-row" aria-label={t("drive.openDirOf", { name: entry.name })} onClick={() => enter(path.concat(entry.name))}>
                <i className={`ph ph-${icon(entry)}`} aria-hidden="true" />
                <span className="rt"><b>{entry.name}</b><small>{meta(team, entry, t)}</small></span>
              </button>
            </li>
          ) : (
            <li className="drive-row" key={entry.path}>
              <i className={`ph ph-${icon(entry)}`} aria-hidden="true" />
              <span className="rt"><b>{entry.name}</b><small>{meta(team, entry, t)}</small></span>
              <DownloadButton className="act ghost" label={entry.name} onError={onError} onDownload={() => downloadUrl(driveFileUrl(team.team_id, entry.path), entry.name)} />
            </li>
          ))}
        </ul>
      ) : <p className="pick-empty">{t("drive.emptyDir")}</p>}
    </div>
  );
}
