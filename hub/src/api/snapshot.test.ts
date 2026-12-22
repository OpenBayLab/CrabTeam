import { setImmediate } from "node:timers/promises";
import { expect, it } from "vitest";
import { edgeLayout } from "../../tests/boot.js";
import { makeTempDir, removeTempDir } from "../../tests/temp-dir.js";
import { createServices, writeLayout } from "../bootstrap.js";
import { createStore } from "../store/index.js";
import { presentProject } from "./snapshot.js";

it("项目删除等待正在读取推进表的快照结束，旧快照不能重新打开已删除项目", async () => {
  const dir = await makeTempDir("snapshot-");
  const store = createStore(dir);
  await writeLayout(store, edgeLayout);
  const config = await store.readHubConfig();
  const deps = createServices(store);
  const { user } = await deps.auth.createAdmin("管理员");
  const team = await deps.team.create({ ...user, team_id: null }, "团队");
  const actor = { ...user, team_id: team.team_id };
  const { project_id: id } = await deps.project.createProject(actor, "项目", 8);
  const [row] = await deps.project.listFor(actor);
  let entered!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const progress = deps.planning.progressCounts;
  deps.planning.progressCounts = async projectId => {
    entered();
    await gate;
    expect(await store.exists(`projects/${projectId}/project.json`)).toBe(true);
    return progress(projectId);
  };
  const pending = presentProject({ store, ...deps }, config, actor, row);
  await reading;
  const deleting = deps.project.deleteProject(actor, id);
  await setImmediate();
  const during = await store.exists(`projects/${id}/project.json`);
  resume();
  try {
    await Promise.all([pending, deleting]);
    expect(during).toBe(true);
    expect(await store.exists(`projects/${id}/project.json`)).toBe(false);
    await expect(presentProject({ store, ...deps }, config, actor, row)).rejects.toMatchObject({ code: "not_found" });
  } finally {
    await deps.project.stop();
    await removeTempDir(dir);
  }
});
