import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type ActionItem } from "../lib/api";
import { Empty, Page } from "../components/ui";
import { ActionRow } from "./MeetingDetail";

const FILTERS = ["All", "Open", "Pushed", "Failed"] as const;
type Filter = (typeof FILTERS)[number];

export default function ActionItems() {
  const [items, setItems] = useState<ActionItem[]>([]);
  const [filter, setFilter] = useState<Filter>("Open");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      setItems(await api.actionItems());
      setError("");
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const visible = useMemo(
    () =>
      items.filter((item) => {
        if (filter === "All") return true;
        if (filter === "Open") return !item.external_id && item.status !== "dismissed";
        if (filter === "Pushed") return Boolean(item.external_id);
        return item.status === "failed";
      }),
    [items, filter]
  );

  return (
    <Page
      title="Action items"
      subtitle="Every commitment KPMG Notely heard, across all meetings. Open a meeting to push its items to DNOPs."
    >
      <div className="mb-5 flex flex-wrap items-center gap-2">
        {FILTERS.map((name) => (
          <button
            key={name}
            onClick={() => setFilter(name)}
            className={`rounded-lg px-3 py-1.5 text-sm transition ${
              filter === name
                ? "bg-ink-800 font-medium text-white"
                : "text-slate-500 hover:text-slate-300"
            }`}
          >
            {name}
          </button>
        ))}
        {error && <span className="ml-2 text-sm text-red-400">{error}</span>}
      </div>

      {visible.length === 0 ? (
        <Empty title="Nothing here" hint="Action items appear once a meeting has been analysed." />
      ) : (
        <div className="space-y-3">
          {visible.map((item) => (
            <ActionRow key={item.id} item={item} onChange={load} showMeeting />
          ))}
        </div>
      )}
    </Page>
  );
}
