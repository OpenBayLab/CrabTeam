export class HubError extends Error {
  readonly code: string;
  readonly status: number;
  readonly extra: Record<string, unknown>;

  constructor(code: string, message: string, status = 400, extra: Record<string, unknown> = {}) {
    super(message);
    this.name = "HubError";
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

export type RevokeReason = "member_removed" | "admin_rebind" | "relogin" | "team_deleted" | "admin_deleted";

export const Errors = {
  codeUsed: (message = "绑定码已使用") => new HubError("code_used", message, 409),
  tokenExpired: () => new HubError("token_expired", "access token 已过期", 401),
  tokenRevoked: (reason: RevokeReason) => new HubError("token_revoked", "token 已吊销", 401, { reason }),
  unauthorized: () => new HubError("unauthorized", "未授权", 401),
  forbidden: () => new HubError("forbidden", "无权操作", 403),
  invalidRequest: (message = "请求无效") => new HubError("invalid_request", message, 400),
  versionConflict: () => new HubError("version_conflict", "推进表版本冲突", 409),
  cardAnswered: () => new HubError("card_answered", "卡片已作答", 409),
  notFound: () => new HubError("not_found", "未找到", 404),
  modeMismatch: () => new HubError("mode_mismatch", "当前 hub 模式不支持该接口", 400),
  sandboxFailed: (message: string) => new HubError("sandbox_failed", message, 502),
};
