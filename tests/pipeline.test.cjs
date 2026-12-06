const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const core = require("../static/studio-pipeline-core.js");

function samplePipeline() {
  return {
    id: "pipe-1",
    name: "雨夜铁道企划",
    next_step_seq: 7,
    snapshots: [],
    steps: [
      {
        id: "A", manual_order: 1, kind: "image", active_spec: 1, active_art: 1,
        specs: [{
          v: 1, prompt: "站台广角构图基准", deps: [], static_refs: [], params: { ratio: "16:9", count: 1 },
          artifacts: [
            { m: 1, asset_id: "a1", based_on: {} },
            { m: 2, asset_id: "a2", based_on: {} },
          ],
        }],
      },
      {
        id: "B", manual_order: 2, kind: "image", active_spec: 2, active_art: 1,
        specs: [
          {
            v: 1, prompt: "银发猫耳少女米白风衣", deps: ["A"], static_refs: [], params: { ratio: "2:3", count: 1 },
            artifacts: [
              { m: 1, asset_id: "b1", based_on: { A: "v1/1" } },
              { m: 2, asset_id: "b2", based_on: { A: "v1/1" } },
            ],
          },
          {
            v: 2, prompt: "银发猫耳少女深红围巾", deps: ["A"], static_refs: [], params: { ratio: "2:3", count: 1 },
            artifacts: [
              { m: 1, asset_id: "b3", based_on: { A: "v1/1" } },
            ],
          },
        ],
      },
      {
        id: "C", manual_order: 3, kind: "image", active_spec: 1, active_art: 1,
        specs: [{
          v: 1, prompt: "近景复古售票亭与透明雨伞", deps: ["A"], static_refs: [], params: { ratio: "1:1", count: 1 },
          artifacts: [{ m: 1, asset_id: "c1", based_on: { A: "v1/1" } }],
        }],
      },
      {
        id: "D", manual_order: 4, kind: "image", active_spec: 1, active_art: 1,
        specs: [{
          v: 1, prompt: "高精背景层", deps: ["A", "C"], static_refs: [], params: { ratio: "16:9", count: 1 },
          artifacts: [{ m: 1, asset_id: "d1", based_on: { A: "v1/1", C: "v1/1" } }],
        }],
      },
      {
        id: "E", manual_order: 5, kind: "quick", active_spec: 1, active_art: 1,
        specs: [{
          v: 1, prompt: "按近景玻璃校准角色光感", deps: ["B", "C"], static_refs: [], params: {},
          artifacts: [
            { m: 1, asset_id: "e1", based_on: { B: "v1/1", C: "v1/1" } },
            { m: 2, asset_id: "e2", based_on: { B: "v2/1", C: "v1/1" } },
          ],
        }],
      },
      {
        id: "F", manual_order: 6, kind: "upscale", active_spec: 1, active_art: 1,
        specs: [{
          v: 1, prompt: "终稿保真超分", deps: ["C", "D"], static_refs: [], params: { factor: 4 },
          artifacts: [{ m: 1, asset_id: "f1", based_on: { C: "v1/1", D: "v1/1" } }],
        }],
      },
    ],
  };
}

test("order-preserving topological sort and interval-packing lanes handle complex A~F DAG", () => {
  const p = samplePipeline();
  // Scramble order to verify Kahn restores valid topological order
  p.steps = [p.steps[5], p.steps[3], p.steps[4], p.steps[2], p.steps[1], p.steps[0]];
  const sorted = core.autoSort(p.steps);
  const idx = new Map(sorted.map((s, i) => [s.id, i]));
  for (const s of sorted) {
    for (const d of core.activeSpecOf(s).deps) {
      assert.ok(idx.get(d) < idx.get(s.id), `${d} must precede ${s.id}`);
    }
  }
  const { laneOf, laneCount } = core.assignLanes(sorted);
  assert.equal(laneCount, 3);
  assert.equal(laneOf.get("A"), 0);
  assert.equal(laneOf.get("D"), 0); // inherits dying parent lane
});

test("switching upstream head automatically matches downstream branch by state hash and reuses on rollback", () => {
  const p = samplePipeline();
  // Initially B is v2/1, E is pinned to v1/1 (based_on B=v1/1) -> stale!
  assert.deepEqual(core.staleDepsOf(p.steps, p.steps.find(s => s.id === "E")), ["B"]);

  // Switch B to v1/2 (no E artifact for v1/2 -> E stays on v1/1 and stale)
  core.switchStepHead(p, "B", 1, 2);
  assert.equal(p.steps.find(s => s.id === "E").active_art, 1);
  assert.deepEqual(core.staleDepsOf(p.steps, p.steps.find(s => s.id === "E")), ["B"]);

  // Switch B back to v2/1 -> E has artifact m=2 matching {B:v2/1, C:v1/1} -> auto-switches to v1/2 (fresh!)
  const resToV2 = core.switchStepHead(p, "B", 2, 1);
  assert.equal(p.steps.find(s => s.id === "E").active_art, 2);
  assert.deepEqual(core.staleDepsOf(p.steps, p.steps.find(s => s.id === "E")), []);
  assert.equal(resToV2.autoMatched.length, 1);
  assert.equal(resToV2.autoMatched[0].stepId, "E");
  assert.equal(resToV2.autoMatched[0].m, 2);

  // Switch B back to v1/1 -> E automatically reuses m=1 matching {B:v1/1, C:v1/1} (fresh!)
  const resBackToV1 = core.switchStepHead(p, "B", 1, 1);
  assert.equal(p.steps.find(s => s.id === "E").active_art, 1);
  assert.deepEqual(core.staleDepsOf(p.steps, p.steps.find(s => s.id === "E")), []);
  assert.equal(resBackToV1.autoMatched[0].m, 1);
});

test("editing a step recipe and reverting back reuses the matching historical spec hash instead of duplicating", () => {
  const p = samplePipeline();
  const b = p.steps.find(s => s.id === "B");
  assert.equal(b.specs.length, 2);
  assert.equal(b.active_spec, 2);

  // Edit B prompt to a brand new text -> mints v3 (because v2 already has an artifact)
  const rNew = core.applyStepEdit(p, "B", { prompt: "全新测试风衣造型" });
  assert.equal(rNew.minted, true);
  assert.equal(b.active_spec, 3);
  assert.equal(b.specs.length, 3);

  // Edit B prompt back to v1's exact prompt -> reuses v1 (and matches v1's artifact)!
  const rReuse = core.applyStepEdit(p, "B", { prompt: "银发猫耳少女米白风衣" });
  assert.equal(rReuse.reusedSpec, true);
  assert.equal(b.active_spec, 1);
  assert.equal(b.specs.length, 3); // no v4 minted
});

test("descendants guard prevents cycles and permanent IDs are never recycled on delete", () => {
  const p = samplePipeline();
  const descA = core.descendantsOf(p.steps, "A");
  assert.deepEqual([...descA].sort(), ["B", "C", "D", "E", "F"]);

  // Attempting to add descendant F as dependency of A is rejected by cycle guard
  core.applyStepEdit(p, "A", { deps: ["F"] });
  assert.deepEqual(core.activeSpecOf(p.steps.find(s => s.id === "A")).deps, []);

  // Delete F, then append a new step -> gets permanent ID G (never recycles F)
  assert.equal(core.removeStep(p, "F"), true);
  const nextId = core.appendStep(p, "tail", "D");
  assert.equal(nextId, "G");
});

test("bespoke geometric micro-icons use custom SVG paths with zero Unicode geometric shapes", () => {
  assert.equal(core.LANE_GLYPHS.length, 4);
  for (const g of core.LANE_GLYPHS) {
    assert.ok(g.path.startsWith("M"), `${g.id} must be an SVG path`);
  }
  const src = fs.readFileSync(require.resolve("../static/studio-pipeline.js"), "utf8");
  assert.equal(/[●◆■▲]/.test(src), false, "studio-pipeline.js must never use Unicode geometric characters");
  assert.equal(/\sstyle=/.test(src), false, "studio-pipeline.js must not emit inline style attributes under strict CSP");
  assert.match(src, /case\s+"pick-static"[\s\S]*?onCommit:/, "pick-static must pass onCommit (not onPick) to StudioPicker");
  assert.match(src, /case\s+"run-step"[\s\S]*?runLocked\(/, "run-step must lock button via StudioFeedback");
  assert.match(src, /case\s+"run-stale"[\s\S]*?runLocked\(/, "run-stale must lock button via StudioFeedback");
});

test("reordering interleaved dynamic and static references persists exact order and reuses spec hash on revert", () => {
  const p = samplePipeline();
  const r1 = core.applyStepEdit(p, "E", {
    deps: ["B", "C"],
    static_refs: ["ref_x"],
    ref_order: ["dep:B", "static:ref_x", "dep:C"],
  });
  assert.equal(r1.changed, true);
  assert.deepEqual(core.activeSpecOf(p.steps.find(s => s.id === "E")).ref_order, ["dep:B", "static:ref_x", "dep:C"]);

  const vAfterAdd = p.steps.find(s => s.id === "E").active_spec;
  // Simulate execution so subsequent reorder mints a new version
  core.activeSpecOf(p.steps.find(s => s.id === "E")).artifacts.push({ m: 1, asset_id: "img_reord", based_on: { B: "v2/1", C: "v1/1" } });

  const r2 = core.applyStepEdit(p, "E", {
    deps: ["C", "B"],
    static_refs: ["ref_x"],
    ref_order: ["static:ref_x", "dep:C", "dep:B"],
  });
  assert.equal(r2.minted, true);
  assert.deepEqual(core.activeSpecOf(p.steps.find(s => s.id === "E")).ref_order, ["static:ref_x", "dep:C", "dep:B"]);

  // Revert back to original interleaved order -> reuses prior spec vAfterAdd!
  const r3 = core.applyStepEdit(p, "E", {
    deps: ["B", "C"],
    static_refs: ["ref_x"],
    ref_order: ["dep:B", "static:ref_x", "dep:C"],
  });
  assert.equal(r3.reusedSpec, true);
  assert.equal(p.steps.find(s => s.id === "E").active_spec, vAfterAdd);
});
