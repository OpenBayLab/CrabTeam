import { useEffect, useRef, useState } from "react";

const SIDE_COLLAPSED_STORAGE_KEY = "crabteam_side_collapsed";
const CHAT_WIDTH_STORAGE_KEY = "crabteam_chat_width";
export const CHAT_DEFAULT_W = 396;
const CHAT_MIN_W = 320;
const CHAT_MAX_W = 780;
const BOARD_MIN_W = 420;

function loadSideCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDE_COLLAPSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function loadChatWidth(): number {
  try {
    const raw = Number(window.localStorage.getItem(CHAT_WIDTH_STORAGE_KEY));
    return Number.isFinite(raw) && raw >= CHAT_MIN_W ? Math.round(raw) : CHAT_DEFAULT_W;
  } catch {
    return CHAT_DEFAULT_W;
  }
}

function clampChatBounds(target: number, collapsed: boolean): { width: number; min: number; max: number } {
  const sideW = collapsed ? 0 : window.innerWidth <= 1024 ? 216 : 248;
  const max = Math.max(CHAT_MIN_W, Math.min(CHAT_MAX_W, Math.floor(window.innerWidth - sideW - BOARD_MIN_W)));
  return {
    width: Math.max(CHAT_MIN_W, Math.min(max, Math.round(target))),
    min: CHAT_MIN_W,
    max,
  };
}

export function useLayout() {
  const [sideCollapsed, setSideCollapsed] = useState<boolean>(loadSideCollapsed);
  const chatPreferredRef = useRef<number>(loadChatWidth());
  const [chatLayout, setChatLayout] = useState(() => clampChatBounds(chatPreferredRef.current, sideCollapsed));
  const [chatSnapping, setChatSnapping] = useState(false);
  const [chatDragging, setChatDragging] = useState(false);
  const [layoutTick, setLayoutTick] = useState(0);

  const sideCollapsedRef = useRef(sideCollapsed);
  sideCollapsedRef.current = sideCollapsed;
  const chatSnapTimerRef = useRef(0);
  const sideTickTimerRef = useRef(0);
  const dragRef = useRef<{ id: number; startX: number; startW: number } | null>(null);
  function applyChatWidth(target: number, opts?: { save?: boolean; snap?: boolean }) {
    const { save = false, snap = false } = opts || {};
    const next = clampChatBounds(target, sideCollapsedRef.current);
    if (snap) {
      window.clearTimeout(chatSnapTimerRef.current);
      setChatSnapping(true);
      chatSnapTimerRef.current = window.setTimeout(() => {
        setChatSnapping(false);
        setLayoutTick((v) => v + 1);
      }, 240);
    }
    setChatLayout(next);
    if (save) {
      chatPreferredRef.current = next.width;
      try {
        window.localStorage.setItem(CHAT_WIDTH_STORAGE_KEY, String(next.width));
      } catch {
        void 0;
      }
    }
    return next.width;
  }

  function toggleSideCollapsed(next: boolean) {
    if (sideCollapsedRef.current === next) return;
    sideCollapsedRef.current = next;
    setSideCollapsed(next);
    try {
      window.localStorage.setItem(SIDE_COLLAPSED_STORAGE_KEY, next ? "1" : "0");
    } catch {
      void 0;
    }
    applyChatWidth(chatPreferredRef.current, { snap: true });
    window.clearTimeout(sideTickTimerRef.current);
    sideTickTimerRef.current = window.setTimeout(() => setLayoutTick((v) => v + 1), 260);
  }

  useEffect(() => {
    const finishDrag = () => {
      if (!dragRef.current) return;
      dragRef.current = null;
      setChatDragging(false);
      document.body.classList.remove("is-resizing");
      setLayoutTick((v) => v + 1);
    };
    const onMove = (ev: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || ev.pointerId !== drag.id) return;
      if (
        (ev.buttons & 1) === 0
        || ev.clientX < 0
        || ev.clientX > window.innerWidth
        || ev.clientY < 0
        || ev.clientY > window.innerHeight
      ) {
        finishDrag();
        return;
      }
      applyChatWidth(drag.startW + (drag.startX - ev.clientX), { save: true });
    };
    const onEnd = (ev: PointerEvent) => {
      if (dragRef.current && ev.pointerId === dragRef.current.id) finishDrag();
    };
    const onResize = () => {
      setChatLayout(clampChatBounds(chatPreferredRef.current, sideCollapsedRef.current));
      setLayoutTick((v) => v + 1);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
    document.documentElement.addEventListener("mouseleave", finishDrag);
    document.documentElement.addEventListener("pointerleave", finishDrag);
    window.addEventListener("blur", finishDrag);
    window.addEventListener("resize", onResize);
    return () => {
      window.clearTimeout(chatSnapTimerRef.current);
      window.clearTimeout(sideTickTimerRef.current);
      document.body.classList.remove("is-resizing");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      document.documentElement.removeEventListener("mouseleave", finishDrag);
      document.documentElement.removeEventListener("pointerleave", finishDrag);
      window.removeEventListener("blur", finishDrag);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  return { sideCollapsed, chatLayout, chatSnapping, chatDragging, setChatDragging, layoutTick,
    toggleSideCollapsed, applyChatWidth, dragRef };
}
