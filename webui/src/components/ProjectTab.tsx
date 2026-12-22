import { useEffect, useRef, useState } from "react";
import { getPlan } from "../api";
import {
  daysLeft,
  deliverablesOf,
  fmtDue,
  isAdmin,
  isLate,
  msStatusLabel,
  shortDay,
} from "../derive";
import { useI18n, type TranslateFn } from "../i18n";
import type { HubInfo, Milestone, PlanDoc, ProgressView, Project, Todo } from "../types";
import { Wait } from "../wait";

function levelOf(items: Milestone[]): Record<string, number> {
  const lv: Record<string, number> = {};
  const walk = (id: string, seen: Set<string>): number => {
    if (lv[id] != null) return lv[id];
    if (seen.has(id)) return 0;
    seen.add(id);
    const node = items.find((item) => item.id === id);
    const deps = node?.depends_on || [];
    const value = (deps.length ? Math.max(...deps.map((dep) => walk(dep, seen))) : -1) + 1;
    lv[id] = value;
    return value;
  };
  items.forEach((item) => walk(item.id, new Set()));
  return lv;
}

function progressOf(id: string, states: Record<string, string>, todos: Todo[]): number {
  if (states[id] === "done") return 1;
  const list = todos.filter((item) => item.milestone_id === id);
  return list.length ? list.filter((item) => item.status === "done").length / list.length : 0;
}

let dagMeasureCtx: CanvasRenderingContext2D | null | undefined;

function measureDagWidth(text: string, fontSpec: string, fontPx: number): number {
  if (dagMeasureCtx === undefined) {
    dagMeasureCtx = typeof document !== "undefined" ? document.createElement("canvas").getContext("2d") : null;
  }
  if (dagMeasureCtx) {
    const family = typeof document !== "undefined" && document.body
      ? (getComputedStyle(document.body).fontFamily || "sans-serif")
      : "sans-serif";
    dagMeasureCtx.font = `${fontSpec} ${family}`;
    return dagMeasureCtx.measureText(text).width;
  }
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    width += cp > 0x2e7f ? fontPx * 1.02 : fontPx * 0.58;
  }
  return width;
}

function wrapDagText(raw: string, maxWidth: number, fontSpec: string, fontPx: number): string[] {
  const clean = (raw || "").replace(/\s+/g, " ").trim();
  if (!clean) return [""];
  const tokens = clean.match(/[A-Za-z0-9_./:-]+|\s+|./gu) || [clean];
  const lines: string[] = [];
  let cur = "";
  const pushCharSplit = (word: string) => {
    for (const ch of word) {
      const cand = cur + ch;
      if (cur && measureDagWidth(cand, fontSpec, fontPx) > maxWidth) {
        lines.push(cur.trimEnd());
        cur = ch;
      } else {
        cur = cand;
      }
    }
  };
  for (const tok of tokens) {
    if (!cur && /^\s+$/.test(tok)) continue;
    const cand = cur + tok;
    if (measureDagWidth(cand, fontSpec, fontPx) <= maxWidth) {
      cur = cand;
      continue;
    }
    if (cur.trim()) {
      lines.push(cur.trimEnd());
      cur = "";
      if (/^\s+$/.test(tok)) continue;
    }
    if (measureDagWidth(tok, fontSpec, fontPx) <= maxWidth) {
      cur = tok;
    } else {
      pushCharSplit(tok);
    }
  }
  if (cur.trim()) lines.push(cur.trimEnd());
  return lines.length ? lines : [clean];
}

function Dag({
  milestones,
  states,
  todos,
  t,
}: {
  milestones: Milestone[];
  states: Record<string, string>;
  todos: Todo[];
  t: TranslateFn;
}) {
  const [, setFontTick] = useState(0);
  useEffect(() => {
    let stop = false;
    document.fonts?.ready?.then(() => {
      if (!stop) setFontTick((n) => n + 1);
    }).catch(() => undefined);
    return () => { stop = true; };
  }, []);

  if (!milestones.length) return null;
  const lv = levelOf(milestones);
  const rows: Record<number, string[]> = {};
  milestones.forEach((item) => {
    const key = lv[item.id] || 0;
    (rows[key] ||= []).push(item.id);
  });
  const W = 236;
  const GX = 24;
  const GY = 40;
  const P = 22;
  const TITLE_LH = 17;
  const SUB_LH = 15;
  const meta: Record<string, {
    titleLines: string[];
    subLines: string[];
    firstTitleY: number;
    firstSubY: number;
    h: number;
  }> = {};
  milestones.forEach((item) => {
    const st = states[item.id] || "pending";
    const stText = msStatusLabel(st, t);
    const titleLines = wrapDagText(item.title, 164, "700 12.5px", 12.5);
    const subLines = wrapDagText(`${item.id} · ${shortDay(item.deadline)} · ${stText}`, 168, "400 12px", 12);
    const single = titleLines.length === 1 && subLines.length === 1;
    const firstTitleY = single ? 25 : 23;
    const lastTitleY = firstTitleY + (titleLines.length - 1) * TITLE_LH;
    const firstSubY = single ? 42 : lastTitleY + 18;
    const lastSubY = firstSubY + (subLines.length - 1) * SUB_LH;
    const h = single ? 58 : lastSubY + 15;
    meta[item.id] = { titleLines, subLines, firstTitleY, firstSubY, h };
  });

  const sortedLevels = Object.keys(rows).map(Number).sort((a, b) => a - b);
  const colsMax = Math.max(...sortedLevels.map((level) => rows[level].length));
  const width = P * 2 + colsMax * W + (colsMax - 1) * GX;
  const pos: Record<string, { x: number; y: number; h: number }> = {};
  let cursorY = P;
  sortedLevels.forEach((level, idx) => {
    const ids = rows[level];
    const rowH = Math.max(...ids.map((id) => meta[id]?.h ?? 58));
    const rowW = ids.length * W + (ids.length - 1) * GX;
    const off = (width - rowW) / 2;
    ids.forEach((id, index) => {
      const nodeH = meta[id]?.h ?? 58;
      pos[id] = {
        x: off + index * (W + GX),
        y: cursorY + Math.round((rowH - nodeH) / 2),
        h: nodeH,
      };
    });
    cursorY += rowH + (idx < sortedLevels.length - 1 ? GY : 0);
  });
  const height = cursorY + P;
  const C = 2 * Math.PI * 11;
  return (
    <div className="dag">
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="group" aria-label={t("project.dagLabel")}>
        {milestones.flatMap((item) => (item.depends_on || []).map((dep) => {
          const from = pos[dep];
          const to = pos[item.id];
          if (!from || !to) return null;
          const sx = from.x + W / 2;
          const sy = from.y + from.h;
          const tx = to.x + W / 2;
          const ty = to.y;
          const cy = (sy + ty) / 2;
          const live = states[dep] === "done" && states[item.id] === "active";
          return <path key={`${dep}-${item.id}`} className={live ? "edge live" : "edge"} d={`M${sx} ${sy} C${sx} ${cy}, ${tx} ${cy}, ${tx} ${ty}`} />;
        }))}
        {milestones.map((item) => {
          const at = pos[item.id];
          const info = meta[item.id];
          if (!at || !info) return null;
          const pr = progressOf(item.id, states, todos);
          const st = states[item.id] || "pending";
          const cx = at.x + 24;
          const cy = at.y + at.h / 2;
          const tx = at.x + 44;
          return (
            <g key={item.id} className={`nd s-${st}`}>
              <foreignObject x={at.x} y={at.y} width={W} height={at.h} aria-hidden="true">
                <div className="milestone-frame" />
              </foreignObject>
              <circle className="ring-bg" cx={cx} cy={cy} r={11} />
              <circle className="ring" cx={cx} cy={cy} r={11} strokeDasharray={`${C * pr} ${C}`} transform={`rotate(-90 ${cx} ${cy})`} />
              <text x={tx} y={at.y + info.firstTitleY}>
                {info.titleLines.map((line, idx) => (
                  <tspan key={idx} x={tx} dy={idx === 0 ? 0 : TITLE_LH}>{line}</tspan>
                ))}
              </text>
              <text className="sub" x={tx} y={at.y + info.firstSubY}>
                {info.subLines.map((line, idx) => (
                  <tspan key={idx} x={tx} dy={idx === 0 ? 0 : SUB_LH}>{line}</tspan>
                ))}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export function ProjectTab({
  project,
  hubs,
  overview,
  overviewLoaded,
  version,
  draftVersion,
  onError,
}: {
  project: Project;
  hubs: HubInfo[];
  overview: ProgressView | undefined;
  overviewLoaded: boolean;
  version: number;
  draftVersion: number;
  onError: (err: unknown) => void;
}) {
  const { t } = useI18n();
  const [ver, setVer] = useState(version);
  const [fetched, setFetched] = useState<{ key: string; doc: PlanDoc } | null>(null);
  const [wait, setWait] = useState(false);
  const report = useRef(onError);
  report.current = onError;

  useEffect(() => {
    setVer(version);
  }, [project.projectKey, version]);

  const latest = overview?.plan ?? null;
  const targetVer = ver || latest?.version || draftVersion || 0;
  const needFetch = Boolean(overviewLoaded && targetVer > 0 && (!latest || targetVer !== latest.version));
  const fetchKey = needFetch ? `${project.projectKey}:${targetVer}` : "";

  useEffect(() => {
    if (!fetchKey || !targetVer) {
      setWait(false);
      return;
    }
    let stop = false;
    setWait(true);
    getPlan(project.projectKey, targetVer).then((doc) => {
      if (!stop) setFetched({ key: fetchKey, doc });
    }).catch((err: unknown) => {
      if (!stop) report.current(err);
    }).finally(() => {
      if (!stop) setWait(false);
    });
    return () => { stop = true; };
  }, [project.projectKey, targetVer, fetchKey]);

  if (!overviewLoaded || (needFetch && wait && fetched?.key !== fetchKey)) {
    return <div className="tab-pad" aria-busy="true"><Wait on /></div>;
  }

  const hero = !needFetch ? latest : (fetched?.key === fetchKey ? fetched.doc : latest);
  if (!hero) {
    return (
      <div className="pj-empty">
        <i className="ph ph-target" aria-hidden="true" />
        <b>{t("project.noPlan")}</b>
        <p>{isAdmin(project, hubs) ? t("project.noPlanAdmin") : t("project.noPlanMember")}</p>
      </div>
    );
  }

  const isDraft = hero.status === "draft" || (!latest && targetVer > 0) || Boolean(latest && targetVer > (latest.version || 0));
  const graph = latest && !isDraft ? latest : hero;
  const milestones = graph.milestones || [];
  const states = overview?.progress?.milestone_states || {};
  const todos = overview?.progress?.todos || [];
  const officialCount = latest?.version || 0;
  const shown = targetVer || hero.version || 1;
  const dels = deliverablesOf(hero);
  const deadline = graph.final_deadline || hero.final_deadline;
  const pc = milestones.length
    ? Math.round(milestones.reduce((sum, item) => sum + progressOf(item.id, states, todos), 0) / milestones.length * 100)
    : 0;
  const lateN = todos.filter((item) => isLate(item, project.utc_offset)).length;

  return (
    <div className="pj">
      <div className="pj-hero">
        <div className="vers">
          {officialCount > 0 ? Array.from({ length: officialCount }, (_, index) => index + 1).map((item) => (
            <button
              type="button"
              key={item}
              className={item === shown ? "on" : ""}
              aria-current={item === shown ? "true" : undefined}
              aria-label={t("project.planVersionOf", { version: item })}
              onClick={() => { if (item !== shown) setVer(item); }}
            >
              v{item}
            </button>
          )) : null}
          {isDraft ? (
            <>
              <button
                type="button"
                className={shown === (hero.version || shown) ? "on" : ""}
                aria-current="true"
                aria-label={t("project.planVersionOf", { version: hero.version || shown })}
              >
                v{hero.version || shown}
              </button>
              <span className="tag need">{t("project.draftTag")}</span>
            </>
          ) : null}
        </div>
        <h3>{hero.name || project.name}</h3>
        {hero.description ? <p>{hero.description}</p> : (isDraft && hero.change_note ? <p>{hero.change_note}</p> : null)}
        {dels.length ? (
          <ul className="pj-dels">
            {dels.map((item) => (
              <li key={item.id}>
                <div className="pj-del-head">
                  {item.need ? <span className="tag need">{t("project.requiredTag")}</span> : null}
                  <span className="pj-del-name">{item.name}</span>
                </div>
                {item.description ? <div className="pj-del-desc">{item.description}</div> : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {isDraft && !latest ? (
        <div className="kpis">
          <div className="kpi"><small>{t("feed.milestone")}</small><b>{milestones.length}</b></div>
          <div className="kpi"><small>{t("feed.requiredDeliverables")}</small><b>{(hero.required_deliverables || []).length}</b></div>
          <div className="kpi"><small>{t("project.ddlLeft")}</small><b>{daysLeft(deadline, project.utc_offset, t)}</b></div>
          <div className="kpi"><small>{t("project.ddl")}</small><b>{fmtDue(deadline, project.utc_offset, t)}</b></div>
        </div>
      ) : (
        <div className="kpis">
          <div className="kpi"><small>{t("project.totalProgress")}</small><b>{pc}%</b></div>
          <div className={`kpi${lateN ? " red" : ""}`}><small>{t("project.overdueTodos")}</small><b>{lateN}</b></div>
          <div className="kpi"><small>{t("project.ddlLeft")}</small><b>{daysLeft(deadline, project.utc_offset, t)}</b></div>
          <div className="kpi"><small>{t("project.ddl")}</small><b>{fmtDue(deadline, project.utc_offset, t)}</b></div>
        </div>
      )}
      {milestones.length ? (
        <>
          <div className="sec-t">{t("project.dagLabel")}</div>
          <Dag milestones={milestones} states={states} todos={todos} t={t} />
        </>
      ) : null}
    </div>
  );
}
