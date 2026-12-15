/**
 * Repo-qualified Redis keys (ADR-0048 Decision 9, issue #6057).
 *
 * The design-concept, reflection (per-anchor and by-file) and autopilot PR-link
 * families were keyed by a bare issue/PR number or file path, so two repos
 * collided. Each accessor in `src/redis/` now takes the GitHub `owner/name`
 * handle first and writes only the qualified key; a read for the Orchestrator
 * repo (and ONLY it) also consults the legacy unqualified key until it TTLs out.
 *
 * Pinned here, per family: two repos get two distinct records, the Orchestrator
 * repo still reads a legacy key, and another repo never sees one.
 */

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import Redis from "ioredis";
import { resolveGithubRepo } from "./_helpers/orchestrator-repo.mts";

process.env.REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379/1";

const dc = await import("../src/redis/design-concept.ts");
const dcDomain = await import("../src/design-concept.ts");
const refl = await import("../src/redis/reflections.ts");
const prLinks = await import("../src/redis/autopilot-runs.ts");
const { closeRedisConnections } = await import("../src/redis/connection.ts");

const ORCH = resolveGithubRepo();
const OTHER = "example-org/other-target";

const INDEX_KEY = "hydra:design-concept:index";
const PR_INDEX_KEY = "hydra:autopilot:prs:index";

// Unique, high-numbered refs so no sibling suite sharing the DB collides.
const DC_REF = "issue-6057001";
const DC_LEGACY_REF = "issue-6057002";
const DC_APPROVE_REF = "issue-6057003";
const REFL_REF = "issue-6057-reflection";
const REFL_LEGACY_REF = "issue-6057-reflection-legacy";
const FILE = "src/redis/6057-fixture.ts";
const LEGACY_FILE = "src/redis/6057-legacy-fixture.ts";
const PR_NUMBER = 6057001;
const PR_LEGACY_NUMBER = 6057002;

let redis: any;

async function cleanOwnState() {
  const keys = [
    `hydra:design-concept:${ORCH}#${DC_REF}`,
    `hydra:design-concept:${OTHER}#${DC_REF}`,
    `hydra:design-concept:${ORCH}#${DC_LEGACY_REF}`,
    `hydra:design-concept:${OTHER}#${DC_LEGACY_REF}`,
    `hydra:design-concept:${DC_LEGACY_REF}`,
    `hydra:design-concept:${ORCH}#${DC_APPROVE_REF}`,
    `hydra:design-concept:${DC_APPROVE_REF}`,
    `hydra:reflections:${ORCH}#${REFL_REF}`,
    `hydra:reflections:${OTHER}#${REFL_REF}`,
    `hydra:reflections:${REFL_LEGACY_REF}`,
    `hydra:reflections:${ORCH}#${REFL_LEGACY_REF}`,
    `hydra:reflections:${OTHER}#${REFL_LEGACY_REF}`,
    `hydra:reflections:by-file:${ORCH}#${FILE}`,
    `hydra:reflections:by-file:${OTHER}#${FILE}`,
    `hydra:reflections:by-file:${LEGACY_FILE}`,
    `hydra:reflections:by-file:${ORCH}#${LEGACY_FILE}`,
    `hydra:reflections:by-file:${OTHER}#${LEGACY_FILE}`,
    `hydra:autopilot:pr:${ORCH}#${PR_NUMBER}`,
    `hydra:autopilot:pr:${OTHER}#${PR_NUMBER}`,
    `hydra:autopilot:pr:${PR_LEGACY_NUMBER}`,
    `hydra:autopilot:pr:${ORCH}#${PR_LEGACY_NUMBER}`,
    `hydra:autopilot:pr:${OTHER}#${PR_LEGACY_NUMBER}`,
  ];
  await redis.del(...keys);
  await redis.zrem(
    INDEX_KEY,
    `${ORCH}#${DC_REF}`,
    `${OTHER}#${DC_REF}`,
    DC_LEGACY_REF,
    `${ORCH}#${DC_LEGACY_REF}`,
    DC_APPROVE_REF,
    `${ORCH}#${DC_APPROVE_REF}`,
  );
  await redis.zrem(
    PR_INDEX_KEY,
    `${ORCH}#${PR_NUMBER}`,
    `${OTHER}#${PR_NUMBER}`,
    String(PR_LEGACY_NUMBER),
    `${ORCH}#${PR_LEGACY_NUMBER}`,
    `${OTHER}#${PR_LEGACY_NUMBER}`,
  );
}

describe("repo-qualified Redis keys (#6057)", () => {
  before(async () => {
    redis = new Redis(process.env.REDIS_URL!);
    await cleanOwnState();
  });

  after(async () => {
    await cleanOwnState();
    redis.disconnect();
    await closeRedisConnections();
  });

  describe("distinct records per repo", () => {
    test("design concept: the same issue number in two repos yields two records", async () => {
      await dc.saveDesignConceptHash(ORCH, DC_REF, Date.now(), ["anchorRef", DC_REF, "scope", "orch"], 3600);
      await dc.saveDesignConceptHash(OTHER, DC_REF, Date.now(), ["anchorRef", DC_REF, "scope", "target"], 3600);

      const orch = await dc.getDesignConceptHash(ORCH, DC_REF);
      const other = await dc.getDesignConceptHash(OTHER, DC_REF);
      assert.equal(orch.scope, "orch");
      assert.equal(other.scope, "target");
      assert.equal(await redis.exists(dc.designConceptHashKey(ORCH, DC_REF)), 1);
      assert.equal(await redis.exists(dc.designConceptHashKey(OTHER, DC_REF)), 1);
      assert.notEqual(dc.designConceptHashKey(ORCH, DC_REF), dc.designConceptHashKey(OTHER, DC_REF));
    });

    test("per-anchor reflection: the same anchor in two repos yields two lists", async () => {
      await refl.pushAnchorReflection(ORCH, REFL_REF, JSON.stringify({ cycleId: "orch-1" }), 3600, 5);
      await refl.pushAnchorReflection(OTHER, REFL_REF, JSON.stringify({ cycleId: "other-1" }), 3600, 5);

      assert.deepEqual(
        (await refl.getAnchorReflections(ORCH, REFL_REF)).map((e: string) => JSON.parse(e).cycleId),
        ["orch-1"],
      );
      assert.deepEqual(
        (await refl.getAnchorReflections(OTHER, REFL_REF)).map((e: string) => JSON.parse(e).cycleId),
        ["other-1"],
      );
    });

    test("by-file reflection: the same file in two repos yields two sets", async () => {
      await refl.addReflectionToFileIndex(ORCH, FILE, "orch-anchor", 3600);
      await refl.addReflectionToFileIndex(OTHER, FILE, "other-anchor", 3600);

      assert.deepEqual(await refl.getReflectionAnchorsByFile(ORCH, FILE), ["orch-anchor"]);
      assert.deepEqual(await refl.getReflectionAnchorsByFile(OTHER, FILE), ["other-anchor"]);
    });

    test("PR link: the same PR number in two repos yields two records", async () => {
      await prLinks.putAutopilotPrLink(ORCH, PR_NUMBER, { skill: "orch-skill" }, 1000);
      await prLinks.putAutopilotPrLink(OTHER, PR_NUMBER, { skill: "other-skill" }, 1000);

      const links = (await prLinks.listAutopilotPrLinksSince(0)).filter(
        (l: Record<string, string>) => l.prNumber === String(PR_NUMBER),
      );
      assert.equal(links.length, 2, "one row per repo, not one collapsed row");
      const byRepo = Object.fromEntries(links.map((l: Record<string, string>) => [l.repo, l.skill]));
      assert.deepEqual(byRepo, { [ORCH]: "orch-skill", [OTHER]: "other-skill" });
    });
  });

  describe("legacy dual-read (Orchestrator repo only)", () => {
    test("design concept: a legacy unqualified hash is still read for the Orchestrator repo", async () => {
      await redis.hset(`hydra:design-concept:${DC_LEGACY_REF}`, "anchorRef", DC_LEGACY_REF, "scope", "orch");
      const got = await dc.getDesignConceptHash(ORCH, DC_LEGACY_REF);
      assert.equal(got.anchorRef, DC_LEGACY_REF);
    });

    test("design concept: another repo never sees a legacy hash with the same number", async () => {
      const got = await dc.getDesignConceptHash(OTHER, DC_LEGACY_REF);
      assert.deepEqual(got, {});
    });

    test("design concept: the qualified record wins over a legacy one", async () => {
      await dc.saveDesignConceptHash(ORCH, DC_LEGACY_REF, Date.now(), ["anchorRef", DC_LEGACY_REF, "scope", "target"], 3600);
      const got = await dc.getDesignConceptHash(ORCH, DC_LEGACY_REF);
      assert.equal(got.scope, "target");
    });

    test("design concept: approving a legacy-keyed artifact updates the legacy hash and creates no partial qualified hash", async () => {
      await redis.hset(`hydra:design-concept:${DC_APPROVE_REF}`, "anchorRef", DC_APPROVE_REF, "scope", "orch", "status", "draft");
      await dc.setDesignConceptField(ORCH, DC_APPROVE_REF, "status", "approved");

      assert.equal((await dc.getDesignConceptHash(ORCH, DC_APPROVE_REF)).status, "approved");
      assert.equal(
        await redis.exists(dc.designConceptHashKey(ORCH, DC_APPROVE_REF)),
        0,
        "no qualified hash holding only the updated field",
      );
    });

    test("design concept: a field update for a repo with no record creates nothing", async () => {
      await dc.setDesignConceptField(OTHER, DC_APPROVE_REF, "status", "approved");
      assert.equal(await redis.exists(dc.designConceptHashKey(OTHER, DC_APPROVE_REF)), 0);
    });

    test("design concept: a legacy index member parses as the Orchestrator repo, a qualified one as its own", () => {
      assert.deepEqual(dc.parseDesignConceptIndexMember("issue-9"), { repo: ORCH, anchorRef: "issue-9" });
      assert.deepEqual(dc.parseDesignConceptIndexMember(`${OTHER}#issue-9`), { repo: OTHER, anchorRef: "issue-9" });
    });

    test("design concept: a qualified save supersedes the legacy index member, so the artifact lists once", async () => {
      await redis.zadd(INDEX_KEY, Date.now(), DC_LEGACY_REF);
      await dc.saveDesignConceptHash(ORCH, DC_LEGACY_REF, Date.now(), ["anchorRef", DC_LEGACY_REF, "scope", "orch"], 3600);

      const members = await redis.zrange(INDEX_KEY, 0, -1);
      assert.ok(members.includes(`${ORCH}#${DC_LEGACY_REF}`));
      assert.ok(!members.includes(DC_LEGACY_REF), "the legacy member is dropped");
    });

    test("design concept handle: the redis key is qualified and the api path carries ?repo= only off the Orchestrator repo", () => {
      const orch = dcDomain.designConceptHandle(ORCH, DC_REF);
      const other = dcDomain.designConceptHandle(OTHER, DC_REF);
      assert.equal(orch.redisKey, dc.designConceptHashKey(ORCH, DC_REF));
      assert.equal(orch.apiPath, `/api/design-concepts/${DC_REF}`);
      assert.equal(other.redisKey, dc.designConceptHashKey(OTHER, DC_REF));
      assert.equal(other.apiPath, `/api/design-concepts/${DC_REF}?repo=${encodeURIComponent(OTHER)}`);
    });

    test("per-anchor reflection: the Orchestrator repo reads the UNION, legacy first; another repo reads none of the legacy", async () => {
      await redis.rpush(`hydra:reflections:${REFL_LEGACY_REF}`, JSON.stringify({ cycleId: "legacy-1" }));
      await refl.pushAnchorReflection(ORCH, REFL_LEGACY_REF, JSON.stringify({ cycleId: "qualified-1" }), 3600, 5);

      const ids = (rows: string[]) => rows.map((e) => JSON.parse(e).cycleId);
      assert.deepEqual(ids(await refl.getAnchorReflections(ORCH, REFL_LEGACY_REF)), ["legacy-1", "qualified-1"]);
      assert.deepEqual(ids(await refl.getAnchorReflections(OTHER, REFL_LEGACY_REF)), []);
    });

    test("by-file reflection: a legacy set member (a whole legacy key) is read back as a bare anchor ref for the Orchestrator repo only", async () => {
      await redis.sadd(`hydra:reflections:by-file:${LEGACY_FILE}`, `hydra:reflections:${REFL_LEGACY_REF}`);
      assert.deepEqual(await refl.getReflectionAnchorsByFile(ORCH, LEGACY_FILE), [REFL_LEGACY_REF]);
      assert.deepEqual(await refl.getReflectionAnchorsByFile(OTHER, LEGACY_FILE), []);
    });

    test("PR link: a legacy unqualified link and index member are read as the Orchestrator repo, and the legacy record is listed once", async () => {
      await redis.hset(`hydra:autopilot:pr:${PR_LEGACY_NUMBER}`, "skill", "legacy-skill", "openedAtMs", "2000");
      await redis.zadd(PR_INDEX_KEY, 2000, String(PR_LEGACY_NUMBER));

      const rows = (await prLinks.listAutopilotPrLinksSince(0)).filter(
        (l: Record<string, string>) => l.prNumber === String(PR_LEGACY_NUMBER),
      );
      assert.equal(rows.length, 1);
      assert.equal(rows[0].repo, ORCH);
      assert.equal(rows[0].skill, "legacy-skill");
    });

    test("PR link: another repo's link with the same PR number never inherits the legacy record", async () => {
      await prLinks.putAutopilotPrLink(OTHER, PR_LEGACY_NUMBER, { skill: "other-skill" }, 5000);
      try {
        const rows = (await prLinks.listAutopilotPrLinksSince(0)).filter(
          (l: Record<string, string>) => l.prNumber === String(PR_LEGACY_NUMBER),
        );
        const other = rows.find((l: Record<string, string>) => l.repo === OTHER);
        const orch = rows.find((l: Record<string, string>) => l.repo === ORCH);
        assert.equal(other?.skill, "other-skill");
        assert.equal(other?.openedAtMs, "5000", "the legacy open time (2000) is not inherited");
        assert.equal(orch?.skill, "legacy-skill", "the Orchestrator row still reads the legacy record");
      } finally {
        await redis.del(`hydra:autopilot:pr:${OTHER}#${PR_LEGACY_NUMBER}`);
        await redis.zrem(PR_INDEX_KEY, `${OTHER}#${PR_LEGACY_NUMBER}`);
      }
    });

    test("PR link: re-stamping a legacy-linked PR keeps its first-seen openedAtMs and supersedes the legacy index member", async () => {
      await prLinks.putAutopilotPrLink(ORCH, PR_LEGACY_NUMBER, { skill: "restamped" }, 9999);

      const rows = (await prLinks.listAutopilotPrLinksSince(0)).filter(
        (l: Record<string, string>) => l.prNumber === String(PR_LEGACY_NUMBER),
      );
      assert.equal(rows.length, 1, "listed once, not as a legacy and a qualified row");
      assert.equal(rows[0].openedAtMs, "2000", "the legacy record's open time wins");
      assert.equal(rows[0].skill, "restamped");
      assert.equal(await redis.zscore(PR_INDEX_KEY, String(PR_LEGACY_NUMBER)), null);
    });
  });
});
