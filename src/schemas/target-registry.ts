/**
 * Schema for the Target Registry `config/fleet/targets.yaml`: the single source
 * of Target identity (which products Hydra builds, where each lives and what
 * host resources it gets).
 *
 * Per the Schemas seam this zod schema is the one source of truth for both the
 * validator and the inferred type. The file is parsed by the shared config-YAML
 * subset parser (`src/config-yaml.ts`, no YAML dependency); the parsed records
 * then `safeParse` through {@link TargetRegistrySchema}, so a bad registry is a
 * typed validation error, never a throw.
 *
 * Every object level is `.strict()`: an unknown key is rejected, never ignored.
 * The cross-entry rules (unique id, unique web port) live on the list schema.
 */
import { z } from "zod";

/** The Target lifecycle values: the one home tests and consumers import. */
export const TARGET_LIFECYCLES = ["onboarding", "active", "retired"] as const;
export type TargetLifecycle = (typeof TARGET_LIFECYCLES)[number];

/** Effective TCP port of a web URL: the explicit port, else the scheme default. */
function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === "https:" ? "443" : "80";
}

/** Lowercase-slug grammar for a Target id; the allocation line names share it. */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** A Target id: the registry's id grammar, imported by every schema keyed by Target id. */
export const TargetIdSchema = z.string().regex(SLUG_PATTERN, "id must be a lowercase slug");

export const TargetEntrySchema = z
  .object({
    id: TargetIdSchema,
    repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "repo must be in owner/name form"),
    workspace: z.string().regex(/^(\/|~\/)\S*$/, "workspace must be absolute or ~/-prefixed"),
    baseBranch: z.string().min(1),
    worktreeRoot: z
      .string()
      .regex(/^(\/|~\/)\S*$/, "worktreeRoot must be absolute or ~/-prefixed")
      .optional(),
    webUrl: z
      .string()
      .refine((v) => URL.canParse(v), "webUrl must be a URL")
      .optional(),
    ciRunner: z.string().min(1),
    lifecycle: z.enum(TARGET_LIFECYCLES),
  })
  .strict();

export type TargetEntry = z.infer<typeof TargetEntrySchema>;

export const TargetRegistrySchema = z.array(TargetEntrySchema).superRefine((entries, ctx) => {
  const ids = new Set<string>();
  const ports = new Map<string, string>();
  entries.forEach((entry, index) => {
    if (ids.has(entry.id)) {
      ctx.addIssue({ code: "custom", path: [index, "id"], message: `duplicate Target id '${entry.id}'` });
    }
    ids.add(entry.id);
    if (entry.webUrl !== undefined && URL.canParse(entry.webUrl)) {
      const port = effectivePort(new URL(entry.webUrl));
      const owner = ports.get(port);
      if (owner !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: [index, "webUrl"],
          message: `web port ${port} is already used by Target '${owner}'`,
        });
      } else {
        ports.set(port, entry.id);
      }
    }
  });
});
