const HINT = "please-open-this-url-and-read-the-instructions";

export function inviteUrl(publicUrl: string, kind: "admin" | "invite", code: string): string {
  return `${publicUrl}/${kind}/${code}/${HINT}`;
}
