import { useEffect } from "react";
import { useLocation } from "react-router-dom";
import { useApi } from "../hooks/useApi.js";
import { useTargets } from "../hooks/useTargets.js";
import { Section } from "./pages/today/Section.jsx";
import {
  splitReleases,
  groupNotesByType,
  projectState,
  currentVersionLabel,
  isCommitIdentity,
  formatReleaseDate,
  shortSha,
  versionAnchorId,
  issueUrl,
  EMPTY_PLACEHOLDER,
} from "../lib/versions-format.ts";

/**
 * Versions — the Today-page panel over `GET /api/versions` (issue #3681,
 * epic #3676 epsilon; wayfinder ticket #3660; the Target card's
 * commit-identity shape is #4172).
 *
 * One collapsible card per project: the current version, that release's notes
 * grouped by Conventional-Commits type, and an "older versions" expander over
 * the rest of `history[]`. Scales from one project to N by stacking cards, so
 * adding a Target to the roster needs no layout change here. A tagless Target
 * instead renders its COMMIT IDENTITY — sha, date, and a visible dirty/clean
 * chip (#4172); the two card shapes differing is accepted, not a defect.
 *
 * Every real decision (the current-vs-older split that prevents rendering the
 * newest release twice, the three degraded states, the note ordering, the
 * commit-identity label) lives in `lib/versions-format.ts` and is unit-tested
 * in `test/versions-format.test.mts` — this file is deliberately a thin
 * renderer, because the dashboard has no component-test runner.
 *
 * The whole panel carries a single `id="versions"` anchor (not one per
 * project) — the footer badge in `Sidebar.jsx` always jumps to the panel as a
 * whole via `/#versions`, and `Today` scrolls to it on that exact hash.
 *
 * Polls every 5 minutes: releases are cut at deploy time, so the 30s/60s
 * cadence the operator-attention sections use would be pure waste here.
 */

/** 5 minutes — releases move far slower than the other Today sections. */
const POLL_MS = 300_000;

/** One `type: description (#issue)` line. */
function NoteLine({ note, scope, directory }) {
  const href = issueUrl(scope, note.issue, directory);
  return (
    <li className="text-sm text-zinc-300 flex gap-2">
      <span className="text-zinc-600 select-none">·</span>
      <span className="min-w-0">
        {note.description}
        {href && (
          <>
            {" "}
            <a
              href={href}
              target="_blank"
              rel="noreferrer"
              className="text-emerald-400 hover:underline"
            >
              #{note.issue}
            </a>
          </>
        )}
      </span>
    </li>
  );
}

/** The notes of one release, grouped and headed by type. */
function NoteGroups({ notes, scope, directory }) {
  const groups = groupNotesByType(notes);

  if (groups.length === 0) {
    return <p className="text-sm text-zinc-500 italic">No release notes in this version.</p>;
  }

  return (
    <div className="space-y-3">
      {groups.map((group) => (
        <div key={group.type}>
          <h4 className="text-xs uppercase tracking-wide text-zinc-500 mb-1">
            {group.label}
            <span className="ml-2 text-zinc-600">{group.notes.length}</span>
          </h4>
          <ul className="space-y-1">
            {group.notes.map((note, i) => (
              <NoteLine key={`${note.raw}-${i}`} note={note} scope={scope} directory={directory} />
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

/** `Jul 29, 2026 · abcdef1` — when a release was cut and what it points at. */
function ReleaseMeta({ release }) {
  return (
    <span className="text-xs text-zinc-500">
      {formatReleaseDate(release.date)}
      <span className="mx-1 text-zinc-700">·</span>
      <code className="font-mono">{shortSha(release.sha)}</code>
    </span>
  );
}

/**
 * The body of a commit-identity card (#4172): what a repository with no
 * release stream can honestly claim — the checked-out commit, when, and
 * whether the working tree matches it. `dirty` is surfaced as an explicit chip
 * (amber when dirty, muted when clean) because it is the load-bearing field:
 * with no deploy path, a restart rebuilds from the working tree, so "what is
 * running" may correspond to no commit at all. The card shape differing from
 * the Orchestrator's release card is accepted, not a defect.
 */
function CommitIdentityBody({ identity }) {
  return (
    <>
      <div className="mb-2 flex flex-wrap items-center gap-2" title={identity.sha}>
        <ReleaseMeta release={identity} />
        {identity.dirty ? (
          <span className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-xs text-amber-300">
            dirty working tree
          </span>
        ) : (
          <span className="rounded bg-zinc-700/60 px-1.5 py-0.5 text-xs text-zinc-400">
            clean tree
          </span>
        )}
      </div>
      <p className="text-sm text-zinc-500 italic">
        No release tags — this repository has no deploy path, so the card reports
        the checked-out commit instead of a version.
      </p>
    </>
  );
}

/** The `<details>` expander over every release that is not the current one. */
function OlderVersions({ older, scope, directory }) {
  if (older.length === 0) return null;

  return (
    <details className="mt-4 border-t border-zinc-700/50 pt-3">
      <summary className="cursor-pointer text-xs uppercase tracking-wide text-zinc-400 hover:text-zinc-200">
        Older versions
        <span className="ml-2 px-1.5 py-0.5 rounded bg-zinc-700/60 text-zinc-300 normal-case">
          {older.length}
        </span>
      </summary>

      <div className="mt-3 space-y-4">
        {older.map((release) => (
          <div key={release.sha || release.version} className="pl-3 border-l border-zinc-700">
            <div className="flex items-baseline gap-2 mb-1">
              <span className="font-mono text-sm text-zinc-200">{release.version}</span>
              <ReleaseMeta release={release} />
            </div>
            <NoteGroups notes={release.notes} scope={scope} directory={directory} />
          </div>
        ))}
      </div>
    </details>
  );
}

/**
 * One project's card. Collapsible (`<details open>`) so an operator watching N
 * projects can fold the ones they aren't shipping today.
 */
function ProjectCard({ project, directory }) {
  const state = projectState(project);
  // A tagless Target's `current` is a CommitIdentity (#4172) — it renders from
  // project.current directly and is deliberately NOT promoted into the release
  // split (splitReleases returns no current for it).
  const identity = state === "ok" && isCommitIdentity(project.current) ? project.current : null;
  const { current, older } = splitReleases(project);

  return (
    <details
      open
      className="bg-zinc-900/40 rounded-md border border-zinc-700/60 p-4"
    >
      <summary className="cursor-pointer flex items-baseline justify-between gap-3">
        <span className="text-sm font-semibold text-zinc-100">{project.name}</span>
        <span
          className={`font-mono text-sm ${
            state === "ok" ? "text-emerald-300" : "text-zinc-500 italic"
          }`}
        >
          {currentVersionLabel(project)}
        </span>
      </summary>

      <div className="mt-3">
        {state === "error" && (
          <div className="bg-red-500/10 border border-red-500/30 text-red-300 rounded-md p-3 text-sm">
            <div className="font-semibold mb-1">Couldn't read releases</div>
            <div className="font-mono break-all text-xs">{project.error || "unknown error"}</div>
          </div>
        )}

        {state === "empty" && (
          <p className="text-sm text-zinc-500 italic">
            {EMPTY_PLACEHOLDER} — this repository has never been tagged.
          </p>
        )}

        {state === "ok" && identity && <CommitIdentityBody identity={identity} />}

        {state === "ok" && !identity && current && (
          <>
            <div className="mb-2">
              <ReleaseMeta release={current} />
            </div>
            <NoteGroups notes={current.notes} scope={project.scope} directory={directory} />
          </>
        )}

        <OlderVersions older={older} scope={project.scope} directory={directory} />
      </div>
    </details>
  );
}

export default function Versions() {
  const { data, error, loading } = useApi("/versions", { poll: POLL_MS });
  const { directory } = useTargets();
  const { hash } = useLocation();
  const projects = data?.projects ?? [];

  // The footer badge links to `/#versions`. React Router does not scroll to a
  // hash on its own, so the panel does it once the cards exist.
  useEffect(() => {
    if (hash !== `#${versionAnchorId()}` || projects.length === 0) return;
    const el = document.getElementById(versionAnchorId());
    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [hash, projects.length]);

  return (
    <Section
      id={versionAnchorId()}
      title="Versions"
      subtitle="Current release and recent notes per repository."
      count={projects.length}
      loading={loading}
      error={error}
      empty={!loading && !error && projects.length === 0}
      emptyMessage="No projects reporting versions."
    >
      <div className="space-y-3">
        {projects.map((project) => (
          <ProjectCard key={`${project.scope}:${project.name}`} project={project} directory={directory} />
        ))}
      </div>
    </Section>
  );
}
