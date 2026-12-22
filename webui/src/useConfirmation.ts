import { useRef, useState } from "react";

export function useConfirmation() {
  const [confirmText, setConfirmText] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<{ name: string; count: number }>();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const pending = useRef<(() => Promise<void> | void) | null>(null);
  function ask(text: string, job: () => Promise<void> | void, target?: { name: string; count: number }) {
    pending.current = job;
    setDeleteTarget(target);
    setConfirmText(text);
    setConfirmOpen(true);
  }

  function closeConfirm() {
    pending.current = null;
    setConfirmOpen(false);
  }

  function accept(run: (job: () => Promise<void>) => Promise<unknown>) {
    const job = pending.current;
    if (!job || confirmBusy) return;
    pending.current = null;
    setConfirmBusy(true);
    void run(async () => { await job(); }).finally(() => {
      setConfirmBusy(false);
      setConfirmOpen(false);
    });
  }
  return { confirmText, deleteTarget, confirmOpen, confirmBusy, ask, closeConfirm, accept };
}
