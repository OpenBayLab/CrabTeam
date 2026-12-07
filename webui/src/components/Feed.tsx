import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { downloadUrl, fileUrl } from "../api";
import {
  chosenText,
  clock,
  dayLabel,
  isAdmin,
  isSelfAvatar,
  planDoneText,
  richSegments,
  senderName,
  shortDay,
  sizeText,
} from "../derive";
import { useI18n, type TranslateFn } from "../i18n";
import type { AnswerItem, Conversation, HubInfo, Message, PlanDoc, Question, Team } from "../types";
import { ActIcon, useBusy, Wait } from "../wait";
import { DownloadButton } from "./DownloadButton";
import { Face } from "./Face";
import { Logo } from "./Logo";

type Picks = Record<string, number[]>;
type Others = Record<string, string>;

function ready(questions: Question[], picks: Picks, others: Others): boolean {
  return questions.every((question) => {
    const picked = picks[question.id] || [];
    if (!picked.length) return false;
    if (picked.includes(-1) && !String(others[question.id] || "").trim()) return false;
    return true;
  });
}

function togglePick(questions: Question[], picks: Picks, qid: string, index: number, asOther: boolean): Picks {
  const question = questions.find((item) => item.id === qid);
  if (!question) return picks;
  const cur = picks[qid] || [];
  let next = cur;
  if (asOther) {
    if (cur.includes(-1)) return picks;
    next = question.multi ? cur.concat(-1) : [-1];
  } else if (!question.multi) {
    next = [index];
  } else {
    next = cur.includes(index) ? cur.filter((item) => item !== index) : cur.concat(index);
  }
  return { ...picks, [qid]: next };
}

function when(iso: string | undefined, t: TranslateFn): string {
  return `${dayLabel(iso, t)} ${clock(iso)}`.trim();
}

function BusyGo({ icon, text, label, onClick }: { icon: string; text: string; label: string; onClick: () => Promise<unknown> }) {
  const go = useBusy();
  return (
    <button className="act go" type="button" aria-label={label} aria-busy={go.on || undefined} disabled={go.on} onClick={() => go.run(onClick)}>
      <ActIcon name={icon} busy={go.on} />{text}
    </button>
  );
}

export function Feed({
  teams,
  hubs,
  team,
  conv,
  messages,
  stick,
  jump,
  plan,
  planLoaded,
  waiting,
  onStick,
  onPeer,
  onPlan,
  onAnswer,
  onConfirm,
  onAgent,
  onRetry,
  onError,
}: {
  teams: Team[];
  hubs: HubInfo[];
  team: Team | null;
  conv: Conversation | null;
  messages: Message[];
  stick: boolean;
  jump: { seq: number; n: number } | null;
  plan: PlanDoc | null;
  planLoaded: boolean;
  waiting: boolean;
  onStick: (stick: boolean) => void;
  onPeer: (kind: string, peer: string) => void;
  onPlan: (version: number) => void;
  onAnswer: (cardId: string, answers: AnswerItem[]) => Promise<void>;
  onConfirm: (draftId: string) => Promise<unknown>;
  onAgent: () => void;
  onRetry: (messageId: string) => Promise<unknown>;
  onError: (err: unknown) => void;
}) {
  const { locale, t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const seen = useRef(0);
  const stickTo = useRef(onStick);
  stickTo.current = onStick;
  const [flash, setFlash] = useState(0);
  const [picks, setPicks] = useState<Record<string, Picks>>({});
  const [others, setOthers] = useState<Record<string, Others>>({});

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onScroll = () => {
      const node = ref.current;
      if (!node) return;
      stickTo.current(node.scrollHeight - node.scrollTop - node.clientHeight < 48);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    if (!flash) return;
    const timer = window.setTimeout(() => setFlash(0), 1200);
    return () => window.clearTimeout(timer);
  }, [flash]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (jump && seen.current !== jump.n) {
      seen.current = jump.n;
      setFlash(0);
      const id = requestAnimationFrame(() => setFlash(jump.seq));
      el.querySelector(`[data-seq="${jump.seq}"]`)?.scrollIntoView({ block: "center" });
      return () => cancelAnimationFrame(id);
    }
    if (stick) el.scrollTop = el.scrollHeight;
  }, [messages, stick, conv?.conversation_id, jump]);

  let day = "";
  let body: ReactNode;
  if (waiting) body = <Wait on />;
  else if (!teams.length) body = <div className="empty empty-brand"><Logo size={64} /><span>{t("feed.noTeams")}</span></div>;
  else if (!team || !conv) body = <p className="empty">{t("feed.pickConv")}</p>;
  else if (!messages.length) body = <p className="empty">{t("feed.noMessages")}</p>;
  else {
    const currentTeam = team;
    const currentConv = conv;
    body = messages.map((msg) => {
      const sender = msg.sender || {};
      const label = dayLabel(msg.created_at, t);
      const head = label && label !== day ? (day = label, <div className="day" role="separator" aria-label={label}><span>{label}</span></div>) : null;
      const flashed = flash === msg.seq;
      const stamp = when(msg.created_at, t);
      if (sender.kind === "system" || msg.kind === "system") {
        return (
          <Fragment key={msg.seq}>
            {head}
            <article className={flashed ? "sys flash" : "sys"} data-seq={msg.seq} aria-label={stamp ? t("feed.systemAt", { stamp }) : t("common.system")}>{msg.text || ""}</article>
          </Fragment>
        );
      }
      const mine = (sender.kind === "member" || sender.kind === "avatar") && sender.member_id === currentTeam.self_user_id;
      const name = sender.kind === "member" && mine ? t("common.me") : senderName(currentTeam, sender, t);
      const clickable = currentConv.type === "group" && sender.kind !== "system" && !mine;
      const id = sender.kind === "manager" ? "manager" : (sender.member_id || "");
      const ai = sender.kind === "manager" || sender.kind === "avatar";
      return (
        <Fragment key={msg.seq}>
          {head}
          <article className={flashed ? "msg flash" : "msg"} data-seq={msg.seq} aria-label={stamp ? `${name} · ${stamp}` : name}>
            <Face id={id} name={name} ai={ai} onClick={clickable ? () => onPeer(sender.kind || "", sender.member_id || "") : undefined} />
            <div className="col">
              <div className="who"><b>{name}</b><time>{clock(msg.created_at)}</time></div>
              <Body
                team={currentTeam}
                conv={currentConv}
                msg={msg}
                messages={messages}
                plan={plan}
                picks={picks[msg.message_id || ""] || {}}
                others={others[msg.message_id || ""] || {}}
                onPick={(qid, index, asOther) => {
                  const key = msg.message_id || "";
                  setPicks((prev) => ({ ...prev, [key]: togglePick(msg.payload?.questions || [], prev[key] || {}, qid, index, asOther) }));
                }}
                onOther={(qid, value) => {
                  const key = msg.message_id || "";
                  setOthers((prev) => ({ ...prev, [key]: { ...(prev[key] || {}), [qid]: value } }));
                  if (value.trim()) {
                    setPicks((prev) => ({ ...prev, [key]: togglePick(msg.payload?.questions || [], prev[key] || {}, qid, -1, true) }));
                  }
                }}
                onAnswer={onAnswer}
                onPlan={onPlan}
                onConfirm={onConfirm}
                planLoaded={planLoaded}
                admin={!!currentTeam && isAdmin(currentTeam, hubs)}
                onAgent={onAgent}
                onRetry={onRetry}
                onError={onError}
                locale={locale}
                t={t}
              />
            </div>
          </article>
        </Fragment>
      );
    });
  }

  return (
    <div id="feed" ref={ref} role="log" aria-label={t("feed.label")} aria-busy={waiting || undefined}>
      {body}
    </div>
  );
}

function Body({
  team,
  conv,
  msg,
  messages,
  plan,
  planLoaded,
  admin,
  picks,
  others,
  onPick,
  onOther,
  onAnswer,
  onPlan,
  onConfirm,
  onAgent,
  onRetry,
  onError,
  locale,
  t,
}: {
  team: Team;
  conv: Conversation;
  msg: Message;
  messages: Message[];
  plan: PlanDoc | null;
  planLoaded: boolean;
  admin: boolean;
  picks: Picks;
  others: Others;
  onPick: (qid: string, index: number, asOther: boolean) => void;
  onOther: (qid: string, value: string) => void;
  onAnswer: (cardId: string, answers: AnswerItem[]) => Promise<void>;
  onPlan: (version: number) => void;
  onConfirm: (draftId: string) => Promise<unknown>;
  onAgent: () => void;
  onRetry: (messageId: string) => Promise<unknown>;
  onError: (err: unknown) => void;
  locale: string;
  t: TranslateFn;
}) {
  const payload = msg.payload;
  if (msg.kind === "question_card" && payload && Array.isArray(payload.questions)) {
    return (
      <QuestionCard
        msg={msg}
        conv={conv}
        messages={messages}
        picks={picks}
        others={others}
        onPick={onPick}
        onOther={onOther}
        onAnswer={onAnswer}
        onError={onError}
        locale={locale}
        t={t}
      />
    );
  }
  if (msg.kind === "answer" && payload) return <AnswerBubble msg={msg} messages={messages} t={t} />;
  if (msg.kind === "agent_setup" || msg.kind === "agent_error") {
    return <AgentCard team={team} conv={conv} msg={msg} onAgent={onAgent} onRetry={onRetry} t={t} />;
  }
  if (msg.kind === "plan_confirm" && payload) {
    const version = Number(payload.version) || 0;
    const done = planDoneText(version, plan, t);
    return (
      <div className="qcard" role="group" aria-label={t("feed.planCardLabel", { version })}>
        <div className="card-h"><i className="ph ph-scroll" aria-hidden="true" />{t("feed.planSubmitted")}<em>v{version}</em></div>
        <div className="card-b">
          <div className="pl-name">{payload.name || ""}</div>
          <div className="pl-stats">
            <div><small>{t("feed.finalDdl")}</small><b>{shortDay(payload.final_deadline)}</b></div>
            <div><small>{t("feed.milestone")}</small><b>{payload.milestone_count ?? 0}</b></div>
            <div><small>{t("feed.requiredDeliverables")}</small><b>{payload.deliverable_count ?? 0}</b></div>
          </div>
          {payload.change_note ? <div className="pl-note">{version > 1 ? t("feed.comparedToPrev") : ""}{payload.change_note}</div> : null}
        </div>
        <div className="card-f">
          {done ? <span className="done-tag"><i className="ph ph-check-circle" aria-hidden="true" />{done}</span> : <span className="qhint">{t("feed.planWaitAdmin")}</span>}
          <span className="grow" />
          <button className="act line" type="button" aria-label={t("feed.viewFullOf", { version })} onClick={() => onPlan(version)}>{t("feed.viewFull")}</button>
          {!done && planLoaded && admin && payload.draft_id ? (
            <BusyGo icon="check" text={t("common.confirm")} label={t("feed.confirmPlanOf", { version })} onClick={() => onConfirm(payload.draft_id || "")} />
          ) : null}
        </div>
      </div>
    );
  }
  return (
    <>
      <div className="txt">{richSegments(msg.text || "", team).map((part, index) => part.at ? <span className="at" key={index}>{part.text}</span> : <span key={index}>{part.text}</span>)}</div>
      {(msg.files || []).map((file) => (
        <div className="file" key={file.file_id}>
          <div className="file-b"><b>{file.name}</b><small>{sizeText(file.size)}</small></div>
          <DownloadButton className="act line" label={file.name} onError={onError} onDownload={() => downloadUrl(fileUrl(team.team_id, file.file_id), file.name)} />
        </div>
      ))}
    </>
  );
}

function AgentCard({
  team,
  conv,
  msg,
  onAgent,
  onRetry,
  t,
}: {
  team: Team;
  conv: Conversation;
  msg: Message;
  onAgent: () => void;
  onRetry: (messageId: string) => Promise<unknown>;
  t: TranslateFn;
}) {
  const teamName = team.name || team.team_id;
  const stamp = when(msg.created_at, t);
  const target = `${teamName}${stamp ? ` · ${stamp}` : ""}`;
  const avatar = isSelfAvatar(team, conv);
  if (msg.kind === "agent_setup") {
    const done = avatar
      ? !!(team.avatar?.enabled && team.avatar.dir?.trim())
      : !!(team.manager?.enabled && team.manager.dir?.trim());
    const who = avatar ? "avatar" : "manager";
    const btnText = done ? t("feed.openSettings") : t("feed.goSettings");
    return (
      <div className="qcard" role="group" aria-label={t("feed.setupAgentCardLabel", { who, team: teamName })}>
        <div className="card-h"><i className="ph ph-sliders-horizontal" aria-hidden="true" />{t("feed.setupAgentHeading", { who })}</div>
        <div className="card-b">
          <div className="pl-name">{avatar ? t("feed.avatarConvCreated") : t("feed.teamCreated", { name: team.name || "" })}</div>
          <p className="pl-note">{t("feed.setupAgentNote", { who })}</p>
        </div>
        <div className="card-f">
          {done ? <span className="done-tag"><i className="ph ph-check-circle" aria-hidden="true" />{t("feed.configured")}</span> : <span className="qhint">{t("feed.setupDirHint", { who })}</span>}
          {done ? <span className="grow" /> : null}
          <button className={done ? "act line" : "act go"} type="button" aria-label={t("common.actionOf", { action: btnText, name: target })} onClick={onAgent}>{btnText}</button>
        </div>
      </div>
    );
  }
  const retried = !!msg.payload?.retried;
  const goText = t("feed.goSettings");
  return (
    <div className="qcard warn" role="group" aria-label={t("feed.managerErrorLabel", { team: teamName })}>
      <div className="card-h"><i className="ph ph-warning-circle" aria-hidden="true" />{t("feed.managerErrorHeading")}</div>
      <div className="card-b">
        <div className="pl-name">{team.name || ""}</div>
        <p className="pl-note">{msg.payload?.reason || t("feed.wakeFailed")}</p>
        {msg.payload?.wake ? <div><div className="wake-k">{t("feed.wakePayload")}</div><div className="wake">{msg.payload.wake}</div></div> : null}
      </div>
      <div className="card-f">
        {retried ? <span className="done-tag"><i className="ph ph-check-circle" aria-hidden="true" />{t("feed.retried")}</span> : <span className="qhint">{t("feed.retryWakeHint")}</span>}
        {retried ? <span className="grow" /> : null}
        <button className="act line" type="button" aria-label={t("common.actionOf", { action: goText, name: target })} onClick={onAgent}>{goText}</button>
        {retried || !msg.message_id ? null : (
          <BusyGo icon="arrow-clockwise" text={t("common.retry")} label={t("feed.retryWakeOf", { target })} onClick={() => onRetry(msg.message_id || "")} />
        )}
      </div>
    </div>
  );
}

function QuestionCard({
  msg,
  conv,
  messages,
  picks,
  others,
  onPick,
  onOther,
  onAnswer,
  onError,
  locale,
  t,
}: {
  msg: Message;
  conv: Conversation;
  messages: Message[];
  picks: Picks;
  others: Others;
  onPick: (qid: string, index: number, asOther: boolean) => void;
  onOther: (qid: string, value: string) => void;
  onAnswer: (cardId: string, answers: AnswerItem[]) => Promise<void>;
  onError: (err: unknown) => void;
  locale: string;
  t: TranslateFn;
}) {
  const [sending, setSending] = useState(false);
  const questions = msg.payload?.questions || [];
  const saved = messages.find((item) => item.kind === "answer" && item.payload?.card_id === msg.message_id) || null;
  const locked = !!(conv.readonly || conv.closed);
  const qSep = locale === "zh-CN" ? "；" : "; ";
  const tag = questions.map((question) => question.q).filter(Boolean).join(qSep) || when(msg.created_at, t) || t("feed.managerQuestion");
  const head = <div className="card-h"><i className="ph ph-chat-centered-dots" aria-hidden="true" />{t("feed.managerQuestion")}</div>;
  if (saved) {
    return (
      <div className="qcard" role="group" aria-label={t("feed.questionLabel", { tag })}>
        {head}
        <div className="card-b">
          <div className="qans">
            {questions.map((question) => {
              const item = (saved.payload?.answers || []).find((answer) => answer.question_id === question.id);
              return <div key={question.id}>{question.q || ""}<br /><b>{chosenText(item, t)}</b></div>;
            })}
          </div>
        </div>
        <div className="card-f"><span className="done-tag"><i className="ph ph-check-circle" aria-hidden="true" />{t("feed.submitted")}</span></div>
      </div>
    );
  }
  const canSend = ready(questions, picks, others) && !!msg.message_id;
  function submit() {
    if (!msg.message_id || sending || !canSend) return;
    const answers = questions.map((question) => {
      const picked = picks[question.id] || [];
      const selected = picked.filter((index) => index >= 0).map((index) => (question.options || [])[index]).filter((item): item is string => !!item);
      const other = picked.includes(-1) ? String(others[question.id] || "").trim() : "";
      return { question_id: question.id, selected, other: other || null };
    });
    setSending(true);
    onAnswer(msg.message_id, answers).catch(onError).finally(() => setSending(false));
  }
  return (
    <form className="qcard" aria-label={t("feed.questionLabel", { tag })} onSubmit={(ev) => { ev.preventDefault(); submit(); }}>
      {head}
      <div className="card-b">
        {questions.map((question) => {
          const sel = picks[question.id] || [];
          const multi = question.multi ? " multi" : "";
          const qtext = question.q || question.id;
          const group = `${msg.message_id}:${question.id}`;
          return (
            <fieldset className="qq" key={question.id} disabled={locked || sending}>
              <legend>{question.q || ""}{question.multi ? <small>{t("feed.multiSelect")}</small> : null}</legend>
              <div className="opts">
                {(question.options || []).map((option, index) => (
                  <label key={index} className={`opt${multi}${sel.includes(index) ? " on" : ""}`}>
                    <input
                      className="pick"
                      type={question.multi ? "checkbox" : "radio"}
                      name={group}
                      checked={sel.includes(index)}
                      onChange={() => onPick(question.id, index, false)}
                      aria-label={`${qtext} · ${option}`}
                    />
                    <span className="rd" aria-hidden="true" />
                    {option}
                  </label>
                ))}
                <div className={`opt${multi}${sel.includes(-1) ? " on" : ""}`}>
                  <label>
                    <input
                      className="pick"
                      type={question.multi ? "checkbox" : "radio"}
                      name={group}
                      checked={sel.includes(-1)}
                      onChange={() => onPick(question.id, -1, true)}
                      aria-label={`${qtext} · ${t("feed.other")}`}
                    />
                    <span className="rd" aria-hidden="true" />
                  </label>
                  <input
                    aria-label={`${qtext} · ${t("feed.otherContent")}`}
                    value={others[question.id] || ""}
                    placeholder={t("feed.otherPlaceholder")}
                    onFocus={() => { if (!locked) onPick(question.id, -1, true); }}
                    onChange={(ev) => onOther(question.id, ev.target.value)}
                  />
                </div>
              </div>
            </fieldset>
          );
        })}
      </div>
      <div className="card-f">
        {locked ? <span className="qhint">{t("feed.readonlyQuestionHint")}</span> : (
          <>
            <span className="qhint">{t("feed.answerHint")}</span>
            <button className="act go" type="submit" disabled={!canSend || sending} aria-busy={sending || undefined} aria-label={t("feed.submitAnswerOf", { tag })}>
              <ActIcon name="paper-plane-tilt" busy={sending} />{t("feed.submit")}
            </button>
          </>
        )}
      </div>
    </form>
  );
}

function AnswerBubble({ msg, messages, t }: { msg: Message; messages: Message[]; t: TranslateFn }) {
  const card = messages.find((item) => item.message_id && item.message_id === msg.payload?.card_id);
  const questions = card?.payload?.questions || [];
  return (
    <div className="ans-bub">
      {(msg.payload?.answers || []).map((answer) => {
        const question = questions.find((item) => item.id === answer.question_id);
        return (
          <Fragment key={answer.question_id}>
            <div className="qa"><i>Q</i><span>{question?.q || answer.question_id}</span></div>
            <div className="qa"><i className="a">A</i><b>{chosenText(answer, t)}</b></div>
          </Fragment>
        );
      })}
    </div>
  );
}
