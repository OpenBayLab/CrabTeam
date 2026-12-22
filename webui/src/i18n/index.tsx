import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { en, type MessageKey } from "./locales/en";
import { zhCN } from "./locales/zh-CN";

export type Locale = "en" | "zh-CN";
export type TranslateFn = (key: MessageKey, vars?: Record<string, string | number>) => string;
export type { MessageKey };

export const LOCALE_STORAGE_KEY = "crabteam_locale";

const CATALOGS: Record<Locale, Record<MessageKey, string>> = {
  en,
  "zh-CN": zhCN,
};

const SERVER_ERRORS_EN: Record<string, string> = {
  "请求失败": "Request failed",
  "上传失败": "Upload failed",
  "下载失败": "Download failed",
  "不能使用该目录": "This directory cannot be used",
  "工作目录已被其他项目使用": "Working directory is already used by another project",
  "需要工作目录": "Working directory is required",
  "先让 agent 注册 CLI": "Register the agent CLI first",
  "manager 未开启": "manager is disabled",
  "avatar 未开启": "avatar is disabled",
  "已经认领该管理员": "This admin identity is already claimed",
  "这个管理员邀请 URL 已经用过了，到服务器重新生成。": "This admin invite URL has already been used. Generate a new one on the server.",
  "无法识别的管理员邀请 URL": "Unrecognized admin invite URL",
  "无法识别的邀请 URL": "Unrecognized invite URL",
  "只能使用管理员邀请 URL": "Only an admin invite URL can be used here",
  "只能使用邀请 URL": "Only a member invite URL can be used here",
  "已经加入该团队": "You have already joined this team",
  "该成员待加入": "This member has a pending invitation.",
  "团队名称已存在": "You already manage a team with this name on this Hub",
  "团队名称无效": "Invalid team name",
  "需要 Hub 管理员权限": "Hub admin access required",
  "邀请状态已变化，请重新选择成员": "The invitations have changed. Select members again.",
  "项目名称已存在": "This team already has a project with this name",
  "成员名称已存在": "A member with this name already exists",
  "该成员处于未加入状态，请先在列表中移除后再重新生成": "This member is pending join. Remove them from the list first to regenerate the invite link.",
  "未找到": "Not found",
  "时区无效": "Invalid timezone",
  "语言无效": "Invalid language",
  "缺少名称": "Name is required",
  "缺少内容": "Message content is required",
  "邀请码已使用": "This invite link has already been used",
  "登录链接已使用": "This login link has already been used",
  "当前 TODO 状态无需生成任务书": "No task brief is needed for this TODO's current status",
  "计划书草稿已过期": "This plan draft is outdated",
  "卡片已作答": "This question card has already been answered",
  "请求体过大": "Request payload is too large",
  "文件过大": "File is too large",
  "不能删除内置分区根目录": "Built-in partition root directories cannot be deleted",
  "不能移动内置分区根目录": "Built-in partition root directories cannot be moved",
  "不能移动到自身或子目录": "Cannot move a directory into itself or its subdirectory",
};

function readInitialLocale(): Locale {
  try {
    const saved = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (saved === "zh-CN" || saved === "en") return saved;
  } catch {
    void 0;
  }
  for (const language of navigator.languages?.length ? navigator.languages : [navigator.language]) {
    const primary = language?.split("-")[0].toLowerCase();
    if (primary === "zh") return "zh-CN";
    if (primary === "en") return "en";
  }
  return "en";
}

export function formatMessage(locale: Locale, key: MessageKey, vars?: Record<string, string | number>): string {
  const template = CATALOGS[locale]?.[key] ?? en[key] ?? key;
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (_, token: string) => (
    Object.prototype.hasOwnProperty.call(vars, token) ? String(vars[token]) : `{${token}}`
  ));
}

export function localizeError(raw: string, locale: Locale): string {
  if (locale === "zh-CN" || !raw) return raw;
  return SERVER_ERRORS_EN[raw] || raw;
}

type I18nContextValue = {
  locale: Locale;
  setLocale: (next: Locale) => void;
  notify: (key: MessageKey, vars?: Record<string, string | number>) => void;
  t: TranslateFn;
};

const I18nContext = createContext<I18nContextValue>({
  locale: "en",
  setLocale: () => undefined,
  notify: () => undefined,
  t: (key, vars) => formatMessage("en", key, vars),
});

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(readInitialLocale);
  const [toast, setToast] = useState<{ id: number; text: string } | null>(null);
  const localeRef = useRef<Locale>(locale);
  const timerRef = useRef<number | null>(null);
  const seqRef = useRef(0);
  localeRef.current = locale;

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const notify = useCallback((key: MessageKey, vars?: Record<string, string | number>) => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    seqRef.current += 1;
    setToast({ id: seqRef.current, text: formatMessage(localeRef.current, key, vars) });
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setToast(null);
    }, 3600);
  }, []);

  const setLocale = useCallback((next: Locale) => {
    if (next === localeRef.current) return;
    localeRef.current = next;
    setLocaleState(next);
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, next);
    } catch {
      void 0;
    }
    notify("ui.langSwitchedToast");
  }, [notify]);

  const t = useCallback<TranslateFn>((key, vars) => formatMessage(locale, key, vars), [locale]);
  const value = useMemo(() => ({ locale, setLocale, notify, t }), [locale, setLocale, notify, t]);

  return (
    <I18nContext.Provider value={value}>
      {children}
      {toast ? (
        <div key={toast.id} id="toast" className="toast" role="status" aria-live="polite">
          <i className="ph ph-check-circle" aria-hidden="true" />
          <span>{toast.text}</span>
        </div>
      ) : null}
    </I18nContext.Provider>
  );
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
