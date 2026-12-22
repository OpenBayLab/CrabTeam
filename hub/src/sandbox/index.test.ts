import { expect, it } from "vitest";
import { createSandbox } from "./index.js";

it("共用 Podman 的两个 Hub 对同号项目使用不同容器", async () => {
  const commands: string[][] = [];
  const podman = {
    async run(args: string[]) {
      commands.push(args);
      return { code: 0, stdout: Buffer.alloc(0), stderr: "", truncated: false };
    },
  };
  const id = "p_12345678";
  for (const hubId of ["h_a", "h_b"]) {
    const sandbox = createSandbox({ image: "ubuntu", hubId, podman });
    await sandbox.create(id);
    await sandbox.startAll([id]);
    await sandbox.destroy(id);
    const name = `crabteam-${hubId}-${id}`;
    expect(commands.splice(0)).toEqual([
      expect.arrayContaining(["run", "--name", name]),
      ["start", name],
      ["rm", "-f", name],
    ]);
  }
});
