import { useEffect, useState } from "react";
import { api, type DnopsPlan } from "../lib/api";

const PROJECT_LEVEL = "";

/** Sort a meeting's open action items onto the DNOPs Action Board: each one
 * under a demand or as a project-level action, reviewed before anything is created. */
export default function DnopsPush({
  meetingId,
  itemIds,
  onDone,
  onClose,
}: {
  meetingId: number;
  itemIds?: number[];
  onDone: (message: string) => void;
  onClose: () => void;
}) {
  const [projects, setProjects] = useState<
    { id: string; name: string; client_name: string | null }[]
  >([]);
  const [project, setProject] = useState("");
  const [plan, setPlan] = useState<DnopsPlan | null>(null);
  const [choice, setChoice] = useState<Record<number, string>>({});
  const [skip, setSkip] = useState<number[]>([]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    api
      .dnopsProjects()
      .then((list) => {
        setProjects(list);
        const last = safeGet("notely.dnopsProject");
        if (last && list.some((p) => p.id === last)) setProject(last);
      })
      .catch((err) => setError((err as Error).message));
  }, []);

  const sort = async () => {
    setBusy("Sorting…");
    setError("");
    setPlan(null);
    try {
      const result = await api.dnopsPlan(meetingId, project, itemIds);
      setPlan(result);
      setChoice(
        Object.fromEntries(
          result.items.map((i) => [i.item_id, i.demand_id ?? PROJECT_LEVEL]),
        ),
      );
      setSkip([]);
      safeSet("notely.dnopsProject", project);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy("");
    }
  };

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
    <div className="rounded-xl border border-ink-700 bg-ink-900/60 p-4">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm font-semibold text-white">
          Send to DNOPs Action Board
        </span>
        <select
          className="input max-w-xs"
          value={project}
          onChange={(e) => {
            setProject(e.target.value);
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
          onClick={sort}
        >
          {busy === "Sorting…" ? busy : plan ? "Sort again" : "Sort items"}
        </button>
        <button
          className="ml-auto text-xs text-slate-500 hover:text-slate-300"
          onClick={onClose}
        >
          Close
        </button>
      </div>

      {error && <p className="mt-3 text-sm text-red-400">{error}</p>}

      {plan && plan.items.length === 0 && (
        <p className="mt-3 text-sm text-slate-400">
          Every action item here has already been sent or dismissed.
        </p>
      )}

      {plan && plan.items.length > 0 && (
        <>
          <p className="mt-3 text-xs text-slate-500">
            Check where each item will go. Change the dropdown to move it, or
            untick it to leave it out.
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
                      <div className="mt-0.5 text-xs text-slate-500">
                        Owner:{" "}
                        {item.owner_matched ? (
                          <span className="text-slate-300">
                            {item.owner_matched}
                          </span>
                        ) : (
                          <span className="text-amber-400">
                            {item.owner
                              ? `"${item.owner}" is not a DNOPs user`
                              : "none named"}{" "}
                            — will be assigned to {item.owner_fallback}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="w-64 shrink-0">
                      <select
                        className="input"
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
                    </div>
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
