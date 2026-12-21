import { useEffect, useRef, useState } from "react";
import { api, type DnopsPlan } from "../lib/api";

const PROJECT_LEVEL = "";

type Project = { id: string; name: string; client_name: string | null };

// Words too common across project names to identify one ("Loan Staff", "LS"...).
const GENERIC = new Set([
  "loan",
  "staff",
  "ls",
  "new",
  "old",
  "code",
  "associates",
  "demands",
  "misc",
  "the",
  "and",
  "meeting",
  "sync",
  "call",
  "daily",
  "weekly",
  "live",
]);

const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1);

/** The one project a meeting title clearly names, or null when none or several fit. */
export function projectFromTitle(
  title: string,
  projects: Project[],
): Project | null {
  const titleText = ` ${words(title).join(" ")} `;
  const titleWords = new Set(words(title));
  const has = (name: string) => {
    const phrase = words(name).join(" ");
    return phrase !== "" && titleText.includes(` ${phrase} `);
  };
  const scored = projects
    .map((project) => {
      // The project's own name in the title outranks its client's name, which
      // several projects can share.
      let score = has(project.name)
        ? 20
        : has(project.client_name ?? "")
          ? 10
          : 0;
      const distinctive = new Set(
        words(`${project.name} ${project.client_name ?? ""}`).filter(
          (w) => !GENERIC.has(w),
        ),
      );
      for (const w of distinctive) if (titleWords.has(w)) score += 1;
      return { project, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((x, y) => y.score - x.score);
  if (scored.length === 0) return null;
  // A title that names two clients belongs to neither; leave the choice to the user.
  const clients = new Set(
    scored.map((entry) => entry.project.client_name ?? entry.project.name),
  );
  if (clients.size > 1) return null;
  if (scored.length > 1 && scored[0].score === scored[1].score) return null;
  return scored[0].project;
}

/** Sort a meeting's open action items onto the DNOPs Action Board: each one
 * under a demand or as a project-level action, reviewed before anything is created. */
export default function DnopsPush({
  meetingId,
  meetingTitle,
  itemIds,
  onDone,
  onClose,
}: {
  meetingId: number;
  meetingTitle: string;
  itemIds?: number[];
  onDone: (message: string) => void;
  onClose: () => void;
}) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [project, setProject] = useState("");
  const [pickedBy, setPickedBy] = useState<"ai" | "title" | "last" | "">("");
  const [pickReason, setPickReason] = useState("");
  const [picking, setPicking] = useState(false);
  const pickedByHand = useRef(false);
  const [loaded, setLoaded] = useState(false);
  const [plan, setPlan] = useState<DnopsPlan | null>(null);
  const [choice, setChoice] = useState<Record<number, string>>({});
  const [fields, setFields] = useState<
    Record<number, { owner: string; priority: string; due: string }>
  >({});
  const setField = (
    id: number,
    patch: Partial<{ owner: string; priority: string; due: string }>,
  ) => setFields((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
  const [skip, setSkip] = useState<number[]>([]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const latestSort = useRef(0);

  useEffect(() => {
    api
      .dnopsProjects()
      .then(async (list) => {
        setProjects(list);
        setLoaded(true);
        // First choice: what the action items themselves are about.
        setPicking(true);
        let suggested: { project_id: string | null; reason: string } | null =
          null;
        try {
          suggested = await api.dnopsSuggestProject(meetingId, itemIds);
        } catch {
          /* fall back to the title / last-used project below */
        }
        setPicking(false);
        if (pickedByHand.current) return;
        if (
          suggested?.project_id &&
          list.some((p) => p.id === suggested.project_id)
        ) {
          setProject(suggested.project_id);
          setPickedBy("ai");
          setPickReason(suggested.reason);
          return;
        }
        const named = projectFromTitle(meetingTitle, list);
        const last = safeGet("notely.dnopsProject");
        if (named) {
          setProject(named.id);
          setPickedBy("title");
        } else if (last && list.some((p) => p.id === last)) {
          setProject(last);
          setPickedBy("last");
        }
        if (suggested?.reason) setPickReason(suggested.reason);
      })
      .catch((err) => setError((err as Error).message))
      .finally(() => setLoaded(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const sort = async (projectId: string) => {
    const run = ++latestSort.current;
    setBusy("Sorting…");
    setError("");
    setPlan(null);
    try {
      const result = await api.dnopsPlan(meetingId, projectId, itemIds);
      if (run !== latestSort.current) return; // the project changed meanwhile
      setPlan(result);
      setChoice(
        Object.fromEntries(
          result.items.map((i) => [i.item_id, i.demand_id ?? PROJECT_LEVEL]),
        ),
      );
      setFields(
        Object.fromEntries(
          result.items.map((i) => [
            i.item_id,
            {
              owner: i.owner_user_id,
              priority: i.priority,
              due: i.due_date ?? "",
            },
          ]),
        ),
      );
      setSkip([]);
      safeSet("notely.dnopsProject", projectId);
    } catch (err) {
      if (run === latestSort.current) setError((err as Error).message);
    } finally {
      if (run === latestSort.current) setBusy("");
    }
  };

  // Sorting starts as soon as a project is chosen (by the title, by last use or
  // by hand) and again when the ticked items change.
  const itemKey = (itemIds ?? []).join(",");
  useEffect(() => {
    if (project) sort(project);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, itemKey]);

  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    panel.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, []);

  const send = async () => {
    if (!plan) return;
    setBusy("Adding…");
    setError("");
    try {
      const assignments = plan.items
        .filter((i) => !skip.includes(i.item_id))
        .map((i) => ({
          item_id: i.item_id,
          demand_id: choice[i.item_id] || null,
          owner_user_id: fields[i.item_id]?.owner,
          priority: fields[i.item_id]?.priority,
          due_date: fields[i.item_id]?.due ?? "",
        }));
      const r = await api.dnopsPush(meetingId, project, assignments);
      const failed = r.total - r.pushed;
      onDone(
        `Added ${r.pushed} to DNOPs: ${r.demand_level} under demands, ${r.project_level} project-level` +
          (failed ? `; ${failed} failed (see the items below).` : "."),
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy("");
    }
  };

  const sending = plan
    ? plan.items.filter((i) => !skip.includes(i.item_id))
    : [];

  return (
    <div
      ref={panel}
      className="rounded-xl border border-sky-700/60 bg-ink-900/60 p-4"
    >
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm font-semibold text-white">
          Send to DNOPs Action Board
        </span>
        <select
          className="input max-w-xs"
          value={project}
          onChange={(e) => {
            pickedByHand.current = true;
            setProject(e.target.value);
            setPickedBy("");
            setPlan(null);
          }}
        >
          <option value="">Choose a project…</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.client_name ? `${p.client_name} · ${p.name}` : p.name}
            </option>
          ))}
        </select>
        <button
          className="btn-ghost"
          disabled={!project || !!busy}
          onClick={() => sort(project)}
        >
          Sort again
        </button>
        <button
          className="ml-auto text-xs text-slate-500 hover:text-slate-300"
          onClick={onClose}
        >
          Close
        </button>
      </div>

      <p className="mt-2 text-xs text-slate-500">
        {!loaded
          ? "Loading your DNOPs projects…"
          : picking && !project
            ? "Reading the action items to pick the project… you can also choose one yourself."
            : !project
              ? `${pickReason ? `Couldn't pick a project automatically: ${pickReason} ` : ""}Choose the project these action items belong to. Sorting starts as soon as you pick one.`
              : pickedBy === "ai"
                ? `Project picked from the action items: ${pickReason} Change it above if it's wrong.`
                : pickedBy === "title"
                  ? "Project picked from the meeting title. Change it above if it's wrong."
                  : pickedBy === "last"
                    ? "Using the project you pushed to last time. Change it above if it's wrong."
                    : ""}
      </p>
      {busy === "Sorting…" && (
        <p className="mt-2 text-sm text-slate-300">
          Sorting the action items into demands and project-level… this takes
          about 15 seconds.
        </p>
      )}

      {error && <p className="mt-3 text-sm text-red-400">{error}</p>}

      {plan && plan.items.length === 0 && (
        <p className="mt-3 text-sm text-slate-400">
          Every action item here has already been sent or dismissed.
        </p>
      )}

      {plan && plan.items.length > 0 && (
        <>
          <p className="mt-3 text-xs text-slate-500">
            Check each item before it's added: where it goes, who owns it, its
            priority and its due date. Untick an item to leave it out.
          </p>
          <div className="mt-2 space-y-2">
            {plan.items.map((item) => {
              const skipped = skip.includes(item.item_id);
              return (
                <div
                  key={item.item_id}
                  className={`rounded-lg border border-ink-800 p-3 ${skipped ? "opacity-40" : ""}`}
                >
                  <div className="flex flex-wrap items-start gap-3">
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={!skipped}
                      onChange={() =>
                        setSkip((prev) =>
                          skipped
                            ? prev.filter((id) => id !== item.item_id)
                            : [...prev, item.item_id],
                        )
                      }
                    />
                    <div className="min-w-0 flex-1">
                      <div className="text-sm text-white">{item.title}</div>
                      <div className="mt-0.5 text-xs text-slate-500">
                        {item.reason}
                      </div>
                      {!item.owner_matched && (
                        <div className="mt-0.5 text-xs text-amber-400">
                          {item.owner
                            ? `"${item.owner}" is not a DNOPs user`
                            : "No owner was named in the meeting"}{" "}
                          — set to {item.owner_fallback}; change it below if
                          needed.
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="mt-3 grid gap-3 pl-7 sm:grid-cols-2 lg:grid-cols-4">
                    <label className="block text-[11px] uppercase tracking-wide text-slate-500">
                      Goes under
                      <select
                        className="input mt-1 normal-case"
                        disabled={skipped}
                        value={choice[item.item_id] ?? PROJECT_LEVEL}
                        onChange={(e) =>
                          setChoice((prev) => ({
                            ...prev,
                            [item.item_id]: e.target.value,
                          }))
                        }
                      >
                        <option value={PROJECT_LEVEL}>
                          Project-level action
                        </option>
                        {plan.demands.map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.code} · {d.role}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="block text-[11px] uppercase tracking-wide text-slate-500">
                      Owner
                      <select
                        className="input mt-1 normal-case"
                        disabled={skipped}
                        value={fields[item.item_id]?.owner ?? ""}
                        onChange={(e) =>
                          setField(item.item_id, { owner: e.target.value })
                        }
                      >
                        {plan.users.map((u) => (
                          <option key={u.id} value={u.id}>
                            {u.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="block text-[11px] uppercase tracking-wide text-slate-500">
                      Priority
                      <select
                        className="input mt-1 normal-case"
                        disabled={skipped}
                        value={fields[item.item_id]?.priority ?? "medium"}
                        onChange={(e) =>
                          setField(item.item_id, { priority: e.target.value })
                        }
                      >
                        <option value="critical">Critical</option>
                        <option value="high">High</option>
                        <option value="medium">Medium</option>
                        <option value="low">Low</option>
                      </select>
                    </label>
                    <label className="block text-[11px] uppercase tracking-wide text-slate-500">
                      Due date
                      <input
                        type="date"
                        className="input mt-1"
                        disabled={skipped}
                        value={fields[item.item_id]?.due ?? ""}
                        onChange={(e) =>
                          setField(item.item_id, { due: e.target.value })
                        }
                      />
                    </label>
                  </div>
                </div>
              );
            })}
          </div>
          <div className="mt-3">
            <button
              className="btn-primary"
              disabled={!!busy || sending.length === 0}
              onClick={send}
            >
              {busy === "Adding…"
                ? busy
                : `Add ${sending.length} to Action Board`}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function safeGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable - the picker just won't remember */
  }
}
