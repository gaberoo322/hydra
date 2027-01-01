/**
 * scripts/lib/artifact-page-registry.ts — the one list of artifact pages.
 *
 * A page is a registry row plus its page script (`scripts/*-artifact.ts`, which
 * exports its `ArtifactPageDef` and has no CLI). `scripts/artifact-page.ts` is the
 * only CLI; no page id, page script path or per-page constant is listed anywhere
 * else, and `test/artifact-page.test.mts` fails when a page script is not a row here.
 */
import { BUILDER_HEALTH_PAGE } from "../builder-health-artifact.ts";
import { DIGEST_PAGE } from "../digest-artifact.ts";
import type { ArtifactPageDef } from "./artifact-page.ts";

export const ARTIFACT_PAGES: readonly ArtifactPageDef[] = [DIGEST_PAGE, BUILDER_HEALTH_PAGE];
