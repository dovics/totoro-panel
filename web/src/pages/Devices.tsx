import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type DeviceRow } from "../api";
import { fmtRate, fmtBytes } from "../lib/format";
import { useConfirm, EmptyState } from "../components/ui";

/**
 * Device registry (M3-1): one card per source IP ever seen on the selected
 * server. Live status (online / connections / rates) is joined from the
 * connection snapshots; alias & notes are operator-editable and persisted.
 */

const ONLINE_WINDOW_MIN = 3;

function DeviceCard({
  device,
  onSaved,
  onDeleted,
}: {
  device: DeviceRow;
  onSaved: () => void;
  onDeleted: () => void;
}) {
  const [alias, setAlias] = useState(device.alias ?? "");
  const [notes, setNotes] = useState(device.notes ?? "");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  // HYPE-116 M4-2: native confirm() replaced by the shared ConfirmDialog.
  const confirm = useConfirm();

  const save = async () => {
    setBusy(true);
    try {
      await api.updateDevice(device.id, { alias: alias.trim() || null, notes: notes.trim() || null });
      setEditing(false);
      onSaved();
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    const ok = await confirm({
      title: `删除设备 ${device.alias || device.ip}`,
      message: "删除该设备的台账记录？下次连入会自动重新登记。",
      confirmLabel: "删除",
      tone: "danger",
    });
    if (!ok) return;
    setBusy(true);
    try {
      await api.deleteDevice(device.id);
      onDeleted();
    } finally {
      setBusy(false);
    }
  };

  const lastSeen = device.lastSeenAt ? new Date(device.lastSeenAt) : null;
  const lastSeenText = lastSeen
    ? lastSeen.toLocaleString("zh-CN", { hour12: false })
    : "-";

  return (
    <div className="card">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className={`inline-block h-2 w-2 rounded-full ${device.online ? "bg-emerald-400" : "bg-zinc-600"}`} />
            <span className="truncate font-medium">{device.alias || device.ip}</span>
            <span className={`badge-${device.online ? "green" : "gray"}`}>
              {device.online ? "在线" : `离线（${ONLINE_WINDOW_MIN} 分钟内有连接判在线）`}
            </span>
          </div>
          <div className="mt-1 font-mono text-xs text-zinc-500">{device.ip}</div>
          {device.notes && <div className="mt-1 text-xs text-zinc-400">{device.notes}</div>}
        </div>
        <div className="flex shrink-0 gap-1">
          <button className="btn-ghost text-xs" onClick={() => setEditing((v) => !v)}>
            {editing ? "取消" : "编辑"}
          </button>
          <button className="btn-ghost text-xs text-red-400 hover:text-red-300" onClick={() => void remove()}>
            删除
          </button>
        </div>
      </div>

      <div className="mt-3 grid grid-cols-3 gap-2 text-center">
        <div className="rounded-lg bg-zinc-900 px-2 py-1.5">
          <div className="text-sm font-semibold">{device.activeConns}</div>
          <div className="text-[10px] text-zinc-500">当前连接</div>
        </div>
        <div className="rounded-lg bg-zinc-900 px-2 py-1.5">
          <div className="text-sm font-semibold text-emerald-400">{fmtRate(device.upBps)}</div>
          <div className="text-[10px] text-zinc-500">上行速率</div>
        </div>
        <div className="rounded-lg bg-zinc-900 px-2 py-1.5">
          <div className="text-sm font-semibold text-sky-400">{fmtRate(device.downBps)}</div>
          <div className="text-[10px] text-zinc-500">下行速率</div>
        </div>
      </div>

      <div className="mt-2 text-[11px] text-zinc-600">
        首次 seen {new Date(device.firstSeenAt).toLocaleString("zh-CN", { hour12: false })} · 最近活跃 {lastSeenText}
      </div>

      {editing && (
        <div className="mt-3 space-y-2 border-t border-zinc-800 pt-3">
          <input className="input" placeholder="备注名（如：我的 iPhone）" value={alias} onChange={(e) => setAlias(e.target.value)} />
          <textarea
            className="input min-h-16"
            placeholder="备注说明（可选）"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
          <div className="flex justify-end gap-2">
            <button className="btn-primary text-xs" disabled={busy} onClick={() => void save()}>
              保存
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default function DevicesPage({ servers }: { servers: { id: string; name: string; type: string }[] }) {
  const sshServers = useMemo(() => servers.filter((s) => s.type === "ssh"), [servers]);
  const [serverId, setServerId] = useState("");
  const [q, setQ] = useState("");
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const activeId = serverId || sshServers[0]?.id || "";

  const refresh = useCallback(async () => {
    if (!activeId) return;
    try {
      const r = await api.devices(activeId);
      setDevices(r.devices);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [activeId]);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 5000);
    return () => clearInterval(t);
  }, [refresh, tick]);

  const filtered = useMemo(() => {
    if (!q.trim()) return devices;
    const needle = q.trim().toLowerCase();
    return devices.filter(
      (d) => d.ip.toLowerCase().includes(needle) || (d.alias ?? "").toLowerCase().includes(needle),
    );
  }, [devices, q]);

  const online = devices.filter((d) => d.online).length;

  return (
    <div className="space-y-4">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-lg font-semibold">设备台账</h1>
            <span className="badge-gray">{devices.length} 台设备</span>
            <span className="badge-green">{online} 在线</span>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <select
            className="input w-full sm:w-52"
            value={activeId}
            onChange={(e) => setServerId(e.target.value)}
          >
            {sshServers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <input
            className="input w-full sm:w-56"
            placeholder="搜索 IP / 备注名…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
      </div>

      {error && <div className="card text-sm text-red-400">{error}</div>}

      {devices.length === 0 && !error && (
        <EmptyState
          title="还没有设备登记"
          hint="设备在首次通过该服务器的代理连入时自动登记（以来源 IP 识别）；需要先在「实时连接」页建立 SSH 监控隧道。"
        />
      )}

      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {filtered.map((d) => (
          <DeviceCard key={d.id} device={d} onSaved={() => setTick((t) => t + 1)} onDeleted={() => setTick((t) => t + 1)} />
        ))}
      </div>
    </div>
  );
}
