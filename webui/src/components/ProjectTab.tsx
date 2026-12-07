import { Fragment, useEffect, useRef, useState } from "react";
import { getPlan, getProject } from "../api";
import {
  daysLeft,
  deliverablesOf,
  fmtDue,
  isAdmin,
  isLate,
  memberName,
  msStatusLabel,
  shortDay,
  stampText,
  todoLabel,
} from "../derive";
import { useI18n, type TranslateFn } from "../i18n";
import type { HubInfo, Milestone, PlanDoc, ProgressDoc, Team, Todo } from "../types";
import { Wait } from "../wait";
import { Face } from "./Face";
import { Liquid } from "./Liquid";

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

function Dag({
  milestones,
  states,
  todos,
  selected,
  onSelect,
  t,
}: {
  milestones: Milestone[];
  states: Record<string, string>;
  todos: Todo[];
  selected: string;
  onSelect: (id: string) => void;
  t: TranslateFn;
}) {
  if (!milestones.length) return null;
  const lv = levelOf(milestones);
  const cols: Record<number, string[]> = {};
  milestones.forEach((item) => {
    const key = lv[item.id] || 0;
    (cols[key] ||= []).push(item.id);
  });
  const rowsMax = Math.max(...Object.values(cols).map((ids) => ids.length));
  const W = 204;
  const H = 56;
  const GX = 48;
  const GY = 18;
  const P = 22;
  const width = P * 2 + Object.keys(cols).length * (W + GX) - GX;
  const height = P * 2 + rowsMax * (H + GY) - GY;
  const pos: Record<string, { x: number; y: number }> = {};
  Object.entries(cols).forEach(([level, ids]) => {
    const off = (height - (ids.length * (H + GY) - GY)) / 2;
    ids.forEach((id, index) => {
      pos[id] = { x: P + Number(level) * (W + GX), y: off + index * (H + GY) };
    });
  });
  const C = 2 * Math.PI * 11;
  return (
    <div className="dag">
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="group" aria-label={t("project.dagLabel")}>
        {milestones.flatMap((item) => (item.depends_on || []).map((dep) => {
          const from = pos[dep];
          const to = pos[item.id];
          if (!from || !to) return null;
          const live = states[dep] === "done" && states[item.id] === "active";
          const d = `M${from.x + W} ${from.y + H / 2} C${from.x + W + GX / 2} ${from.y + H / 2}, ${to.x - GX / 2} ${to.y + H / 2}, ${to.x} ${to.y + H / 2}`;
          return <path key={`${dep}-${item.id}`} className={live ? "edge live" : "edge"} d={d} />;
        }))}
        {milestones.map((item) => {
          const at = pos[item.id];
          if (!at) return null;
          const pr = progressOf(item.id, states, todos);
          const st = states[item.id] || "pending";
          const stText = msStatusLabel(st, t);
          const cx = at.x + 24;
          const cy = at.y + H / 2;
          return (
            <g
              key={item.id}
              className={`nd s-${st}${selected === item.id ? " is-sel" : ""}`}
              role="button"
              tabIndex={0}
              aria-pressed={selected === item.id}
              aria-label={t("project.filterNodeLabel", { title: item.title, status: stText, percent: Math.round(pr * 100) })}
              onClick={() => onSelect(item.id)}
              onKeyDown={(ev) => {
                if (ev.key !== "Enter" && ev.key !== " ") return;
                ev.preventDefault();
                onSelect(item.id);
              }}
            >
              <rect x={at.x} y={at.y} width={W} height={H} rx={14} />
              <circle className="ring-bg" cx={cx} cy={cy} r={11} />
              <circle className="ring" cx={cx} cy={cy} r={11} strokeDasharray={`${C * pr} ${C}`} transform={`rotate(-90 ${cx} ${cy})`} />
              <text x={at.x + 44} y={at.y + 24}>{item.title}</text>
              <text className="sub" x={at.x + 44} y={at.y + 41}>{item.id} · {shortDay(item.deadline)} · {stText}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export function ProjectTab({
  team,
  hubs,
  version,
  revision,
  onError,
}: {
  team: Team;
  hubs: HubInfo[];
  version: number;
  revision: number;
  onError: (err: unknown) => void;
}) {
  const { locale, t } = useI18n();
  const [ver, setVer] = useState(version);
  const [latest, setLatest] = useState<PlanDoc | null>(null);
  const [hero, setHero] = useState<PlanDoc | null>(null);
  const [progress, setProgress] = useState<ProgressDoc | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [wait, setWait] = useState(true);
  const [mine, setMine] = useState(false);
  const [sel, setSel] = useState("");
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const report = useRef(onError);
  report.current = onError;
  useEffect(() => {
    let stop = false;
    getProject(team.team_id).then(async (proj) => {
      if (stop) return;
      setLatest(proj.plan);
      setProgress(proj.progress);
      const current = ver || proj.plan?.version || 0;
      if (proj.plan && current === proj.plan.version) setHero(proj.plan);
      else if (current) {
        try {
          const old = await getPlan(team.team_id, current);
          if (!stop) setHero(old);
        } catch (err) {
          if (!stop) {
            report.current(err);
            setHero(proj.plan);
          }
        }
      } else if (!stop) setHero(null);
      if (!stop) setLoaded(true);
    }).catch((err: unknown) => {
      if (!stop) report.current(err);
    }).finally(() => {
      if (!stop) setWait(false);
    });
    return () => { stop = true; };
  }, [team.team_id, ver, revision]);
  if (wait) return <div className="tab-pad" aria-busy="true"><Wait on /></div>;
  if (!loaded) return null;
  if (!hero) {
    return <div className="pj-empty"><i className="ph ph-target" aria-hidden="true" /><b>{t("project.noPlan")}</b><p>{isAdmin(team, hubs) ? t("project.noPlanAdmin") : t("project.noPlanMember")}</p></div>;
  }
  const graph = latest || hero;
  const milestones = graph.milestones || [];
  const states = progress?.milestone_states || {};
  const todos = progress?.todos || [];
  const count = latest?.version || hero.version || 0;
  const shown = ver || hero.version || 0;
  const dels = deliverablesOf(hero);
  const deadline = (latest || hero).final_deadline;
  const pc = milestones.length ? Math.round(milestones.reduce((sum, item) => sum + progressOf(item.id, states, todos), 0) / milestones.length * 100) : 0;
  const lateN = todos.filter((item) => isLate(item, team.utc_offset)).length;
  const colon = locale === "zh-CN" ? "：" : ": ";
  const sep = t("common.listSep");
  let list = todos;
  if (mine) list = list.filter((item) => item.assignee === team.self_user_id);
  if (sel) list = list.filter((item) => item.milestone_id === sel);
  return (
    <div className="pj">
      <div className="pj-hero">
        <div className="vers">
          {Array.from({ length: count }, (_, index) => index + 1).map((item) => (
            <button type="button" key={item} className={item === shown ? "on" : ""} aria-current={item === shown ? "true" : undefined} aria-label={t("project.planVersionOf", { version: item })} onClick={() => { if (item === shown) return; setWait(true); setVer(item); }}>v{item}</button>
          ))}
        </div>
        <h3>{hero.name || team.name}</h3>
        {hero.description ? <p>{hero.description}</p> : null}
        {dels.length ? (
          <ul className="pj-dels">
            {dels.map((item) => <li key={`${item.need}:${item.name}`}>{item.need ? <span className="tag need">{t("project.requiredTag")}</span> : null}{item.name}</li>)}
          </ul>
        ) : null}
      </div>
      <div className="kpis">
        <div className="kpi"><small>{t("project.totalProgress")}</small><b>{pc}%</b></div>
        <div className={`kpi${lateN ? " red" : ""}`}><small>{t("project.overdueTodos")}</small><b>{lateN}</b></div>
        <div className="kpi"><small>{t("project.ddlLeft")}</small><b>{daysLeft(deadline, team.utc_offset, t)}</b></div>
        <div className="kpi"><small>{t("project.ddl")}</small><b>{fmtDue(deadline, team.utc_offset, t)}</b></div>
      </div>
      <div className="sec-t">{t("project.dagLabel")}<small>{t("project.clickNodeHint")}</small></div>
      <Dag milestones={milestones} states={states} todos={todos} selected={sel} onSelect={(id) => setSel((cur) => cur === id ? "" : id)} t={t} />
      <div className="sec-t">
        {t("project.progressTable")}
        {sel ? <small>{sel} · <button type="button" className="link" onClick={() => setSel("")}>{t("project.clearFilter")}</button></small> : null}
        <Liquid seg label={t("project.todoScope")} instantKey={`todos:${locale}`}>
          <button type="button" className={mine ? "on" : ""} aria-pressed={mine} onClick={() => setMine(true)}>{t("project.myTodos")}</button>
          <button type="button" className={mine ? "" : "on"} aria-pressed={!mine} onClick={() => setMine(false)}>{t("project.allTodos")}</button>
        </Liquid>
      </div>
      <div className="tbl">
        <table className="tt">
          <thead>
            <tr><th scope="col">{t("project.colTask")}</th><th scope="col" className="c-mid">{t("project.colMilestone")}</th><th scope="col">{t("project.colAssignee")}</th><th scope="col">{t("project.colDue")}</th><th scope="col" className="c-chk">{t("project.colCheck")}</th><th scope="col">{t("project.colStatus")}</th></tr>
          </thead>
          <tbody>
            {list.length ? list.map((todo) => {
              const late = isLate(todo, team.utc_offset);
              const who = memberName(team, todo.assignee, t);
              const actor = (by: string) => by === "manager" ? "manager" : memberName(team, by, t);
              return (
                <Fragment key={todo.id}>
                  <tr className={`r${late ? " is-late" : ""}`}>
                    <td>
                      <button
                        type="button"
                        className="link"
                        aria-expanded={!!open[todo.id]}
                        aria-controls={`todo-${todo.id}`}
                        aria-label={open[todo.id] ? t("project.collapseTodo", { title: todo.title }) : t("project.expandTodo", { title: todo.title })}
                        onClick={() => setOpen((prev) => ({ ...prev, [todo.id]: !prev[todo.id] }))}
                      >
                        {todo.title}
                      </button>
                    </td>
                    <td className="mid c-mid">{todo.milestone_id}</td>
                    <td><span className="who2"><Face id={todo.assignee} name={who} size="sm" />{who}</span></td>
                    <td className="due">{fmtDue(todo.due_at, team.utc_offset, t)}</td>
                    <td className="c-chk">{todo.check_at !== todo.due_at ? fmtDue(todo.check_at, team.utc_offset, t) : <span className="same">{t("project.sameAsDue")}</span>}</td>
                    <td><span className={`tag ${todo.status}`}>{todoLabel(todo.status, t)}</span>{late ? " " : null}{late ? <span className="tag late">{t("project.overdue")}</span> : null}</td>
                  </tr>
                  <tr className="x" id={`todo-${todo.id}`} hidden={!open[todo.id]}>
                    <td colSpan={6}>
                      <b>{t("project.requirements")}</b>{todo.requirements || ""}
                      {todo.files?.length ? <><br /><b>{t("project.submittedFiles")}</b>{todo.files.join(sep)}</> : null}
                      {(todo.history || []).map((item, index) => (
                        <div key={index}><b>{stampText(item.at)}</b> {actor(item.by)}{colon}{item.note || ""}</div>
                      ))}
                    </td>
                  </tr>
                </Fragment>
              );
            }) : <tr><td className="empty-row" colSpan={6}>{t("project.noMatchingTodos")}</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
