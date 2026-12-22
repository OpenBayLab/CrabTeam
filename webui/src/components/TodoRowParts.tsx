import { useRef, useState } from "react";
import { downloadUrl, fileUrl } from "../api";
import { useI18n } from "../i18n";
import type { Message, Project, Todo } from "../types";
import { useDelayed } from "../wait";

export function resolveTodoFileName(
  project: Project,
  fileId: string,
  messagesByConv: Record<string, Message[]>,
): string {
  for (const conv of project.conversations || []) {
    for (const msg of messagesByConv[conv.conversationKey] || []) {
      for (const file of msg.files || []) {
        if (file.file_id === fileId && file.name) return file.name;
      }
    }
  }
  return fileId;
}

export function TodoFileChip({
  projectId,
  fileId,
  name,
  onError,
}: {
  projectId: string;
  fileId: string;
  name: string;
  onError: (err: unknown) => void;
}) {
  const { t } = useI18n();
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const spin = useDelayed(busy);
  const action = done ? t("common.downloaded") : t("common.download");
  const icon = done ? "check" : spin ? "circle-notch spin" : "download-simple";
  const label = t("common.actionOf", { action, name });
  return (
    <button
      type="button"
      className={`todo-file-chip${done ? " did" : ""}`}
      aria-label={label}
      data-tip={label}
      aria-busy={busy || undefined}
      disabled={busy}
      onClick={() => {
        if (lock.current) return;
        lock.current = true;
        setBusy(true);
        downloadUrl(fileUrl(projectId, fileId), name).then(() => {
          setBusy(false);
          setDone(true);
          window.setTimeout(() => {
            setDone(false);
            lock.current = false;
          }, 1000);
        }).catch((err: unknown) => {
          setBusy(false);
          lock.current = false;
          onError(err);
        });
      }}
    >
      <i className={`ph ph-${icon}`} aria-hidden="true" />
      <span>{name}</span>
    </button>
  );
}

export function TodoStatusIcon({ todo, late }: { todo: Todo; late: boolean }) {
  if (todo.status === "done") {
    return <span className="st-ic done"><i className="ph-fill ph-check-circle" aria-hidden="true" /></span>;
  }
  if (todo.status === "cancelled") {
    return <span className="st-ic"><i className="ph ph-minus-circle" aria-hidden="true" /></span>;
  }
  if (todo.status === "rejected") {
    return <span className="st-ic rejected"><i className="ph ph-arrow-counter-clockwise" aria-hidden="true" /></span>;
  }
  if (late) {
    return <span className="st-ic late"><i className="ph-fill ph-warning-circle" aria-hidden="true" /></span>;
  }
  return <span className="st-ic"><i className="ph ph-circle" aria-hidden="true" /></span>;
}
