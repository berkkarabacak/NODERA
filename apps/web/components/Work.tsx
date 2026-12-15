"use client";
import {
  Bot,
  ArrowUp,
  ArrowDown,
  ChevronsUp,
  Equal,
  CircleDashed,
  CircleCheck,
  CircleDot,
  CircleEllipsis,
  LockKeyhole,
} from "lucide-react";
import { useEffect, useRef } from "react";
import type { WorkItemDto } from "@nodera/contracts";

export function Status({ item }: { item: WorkItemDto }) {
  const Icon =
    item.statusCategory === "done"
      ? CircleCheck
      : item.statusCategory === "review"
        ? CircleEllipsis
        : item.statusCategory === "active"
          ? CircleDot
          : CircleDashed;
  return (
    <span className={"status " + item.statusCategory}>
      <Icon size={13} />
      {item.status}
    </span>
  );
}
export function Priority({ item }: { item: WorkItemDto }) {
  const Icon = {
    low: ArrowDown,
    normal: Equal,
    high: ArrowUp,
    urgent: ChevronsUp,
  }[item.priority];
  return (
    <span className={"priority " + item.priority} title={item.priority}>
      <Icon size={16} aria-label={item.priority} />
    </span>
  );
}
export function Responsible({ item }: { item: WorkItemDto }) {
  const actor = item.claim?.actor ?? item.assignee;
  if (!actor) return <span className="muted">Unassigned</span>;
  return (
    <span
      className="person"
      title={
        item.claim
          ? "Claimed by " + actor.displayName
          : "Assigned to " + actor.displayName
      }
    >
      {actor.kind === "agent" ? (
        <Bot size={16} />
      ) : (
        <span className="avatar mini">{actor.displayName[0]}</span>
      )}
      {actor.displayName}
      {item.claim && <LockKeyhole size={12} aria-label="Claimed" />}
    </span>
  );
}

export function usePolling(
  refresh: () => Promise<void>,
  paused = false,
  ms = 6500,
) {
  const latest = useRef(refresh);
  useEffect(() => {
    latest.current = refresh;
  });
  useEffect(() => {
    if (paused) return;
    let busy = false;
    async function tick() {
      if (busy || document.hidden) return;
      busy = true;
      try {
        await latest.current();
      } finally {
        busy = false;
      }
    }
    const timer = setInterval(tick, ms);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [paused, ms]);
}
