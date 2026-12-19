import { isMemberRpcEvent, type MemberRpcEvent, type RpcMessage } from "../process/rpc-types";
export type OverviewActionKind =
  | "thinking" | "output" | "read" | "modify" | "tool"
  | "complete" | "compacting" | "crashed" | "stopped";

export interface OverviewAction {
  readonly id: number;
  readonly kind: OverviewActionKind;
  readonly status: "active" | "done" | "error";
  readonly toolName?: string;
  /** Arrival instant of the recording event, clamped to never move backwards. */
  readonly at: number;
  /**
   * Instant the record stopped being active. Written exactly once. Records that
   * are appended already terminal (complete / crashed / stopped and a repaired
   * compaction) carry `endedAt === at`: they occupy the cell at their start.
   */
  readonly endedAt?: number;
}

/** Timeline evidence for one member. P1 exposes data only; nothing here renders. */
export interface TimelineInfo {
  /** Earliest instant with trusted observation; earlier cells are unobserved. */
  readonly knownFrom?: number;
  /** True once the bounded ring dropped records (session total > retained). */
  readonly truncated: boolean;
  /** Closed turns in ascending order, at most TURN_CAPACITY entries. */
  readonly turns: readonly (readonly [number, number])[];
  /** Start of the turn that has no end yet (drives the "waiting" state). */
  readonly openTurnStart?: number;
}

export interface MemberOverviewStoreOptions {
  /** Injectable clock; deterministic tests pass a fake, production uses Date.now. */
  clock?: () => number;
}

export interface MemberOverviewStore {
  onEvent(name: string, event: unknown): boolean;
  getRecentActions(name: string): readonly OverviewAction[];
  /** Confirmed member-side compaction, independent of dispatch reservations. */
  isCompacting(name: string): boolean;
  /** Observation horizon, truncation flag, and turn intervals for the timeline. */
  getTimelineInfo(name: string): TimelineInfo;
  /** Latest instant any member recorded activity; undefined before the first record. */
  getLastActivityAt(): number | undefined;
  syncMembers(names: readonly string[]): void;
  clear(): void;
  /** Only confirmed physical compaction; never the dispatch reservation. */
  markCompacting(name: string, active: boolean): boolean;
}

const CAPACITY = 64;
const MAX_TOOL_ID = 256;
const MAX_TOOL_NAME = 80;
/** Recent turn intervals kept per member; older turns fall out of the window anyway. */
const TURN_CAPACITY = 16;
const EMPTY: readonly OverviewAction[] = Object.freeze([]);
const EMPTY_TIMELINE: TimelineInfo = Object.freeze({
  truncated: false,
  turns: Object.freeze([]) as readonly (readonly [number, number])[],
});
type BlockKind = "thinking" | "output" | "tool";
interface Entry {
  action: OverviewAction;
  live: boolean;
  blockKey?: string;
  blockKind?: BlockKind;
  blockIndex?: number;
  toolId?: string;
}
interface Member {
  ring: (Entry | undefined)[];
  head: number;
  count: number;
  totalCount: number;
  blocks: Map<string, Entry>;
  tools: Map<string, Entry>;
  // Fixed-size watermarks prevent an evicted block's late delta resurrecting it.
  evicted: Record<BlockKind, number>;
  ended: boolean;
  messageClosed: boolean;
  dead: boolean;
  compacting: boolean;
  compactionEnded: boolean;
  compactionTurn: boolean;
  compaction?: Entry | undefined;
  /** First instant this member was observed at all; survives restarts and eviction. */
  firstObservedAt: number;
  /** Closed turn intervals, oldest first, bounded by TURN_CAPACITY. */
  turns: { start: number; end: number }[];
  /** Start of the open turn, or undefined when no turn is running. */
  turnStart?: number | undefined;
}

function toolId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_TOOL_ID ? value : undefined;
}
function shortToolName(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value.slice(0, MAX_TOOL_NAME) : undefined;
}
function classify(name: unknown): OverviewActionKind {
  return name === "read" ? "read" : name === "write" || name === "edit" ? "modify" : "tool";
}
function failed(event: MemberRpcEvent | RpcMessage): boolean {
  return event.isError === true || event.success === false || event.aborted === true ||
    Boolean(event.error) || Boolean(event.errorMessage);
}

/** Team-session display storage. No RPC, timers, control-plane writes, or raw payload retention. */
export function createMemberOverviewStore(options: MemberOverviewStoreOptions = {}): MemberOverviewStore {
  const clock = options.clock ?? Date.now;
  const members = new Map<string, Member>();
  let nextId = 1;
  // One global monotonic clamp. Per-member clamps would let member A's corrected
  // timestamp overtake member B's, which inverts the shared timeline.
  let lastStamp = 0;
  let lastActivityAt: number | undefined;

  /** Monotonic "now": a backward clock jump compresses events onto the current instant. */
  function stamp(): number {
    const now = clock();
    if (Number.isFinite(now) && now > lastStamp) lastStamp = now;
    return lastStamp;
  }
  function noteActivity(at: number): void {
    if (lastActivityAt === undefined || at > lastActivityAt) lastActivityAt = at;
  }
  function closeTurn(m: Member): void {
    if (m.turnStart === undefined) return;
    m.turns.push({ start: m.turnStart, end: stamp() });
    if (m.turns.length > TURN_CAPACITY) m.turns.shift();
    m.turnStart = undefined;
  }
  function openTurn(m: Member): void {
    // A run that started before the previous end was observed closes it here.
    closeTurn(m);
    m.turnStart = stamp();
  }

  function member(name: string): Member {
    let m = members.get(name);
    if (!m) {
      m = {
        ring: new Array(CAPACITY), head: 0, count: 0, totalCount: 0,
        blocks: new Map(), tools: new Map(), evicted: { thinking: -1, output: -1, tool: -1 },
        ended: false, messageClosed: false, dead: false,
        compacting: false, compactionEnded: false, compactionTurn: false,
        firstObservedAt: stamp(), turns: [],
      };
      members.set(name, m);
    }
    return m;
  }
  function entries(m: Member): Entry[] {
    const out: Entry[] = [];
    for (let i = 0; i < m.count; i++) out.push(m.ring[(m.head + i) % CAPACITY]!);
    return out;
  }
  function append(m: Member, kind: OverviewActionKind, status: OverviewAction["status"], name?: string): Entry {
    m.totalCount++;
    const at = stamp();
    const entry: Entry = {
      action: Object.freeze({
        id: nextId++, kind, status,
        ...(name ? { toolName: name } : {}),
        at,
        ...(status === "active" ? {} : { endedAt: at }),
      }),
      live: true,
    };
    noteActivity(at);
    if (m.count === CAPACITY) {
      const old = m.ring[m.head]!;
      old.live = false;
      if (old.blockKey && m.blocks.get(old.blockKey) === old) {
        m.blocks.delete(old.blockKey);
        m.evicted[old.blockKind!] = Math.max(m.evicted[old.blockKind!], old.blockIndex!);
      }
      if (old.toolId && m.tools.get(old.toolId) === old) m.tools.delete(old.toolId);
      m.ring[m.head] = entry;
      m.head = (m.head + 1) % CAPACITY;
    } else {
      m.ring[(m.head + m.count) % CAPACITY] = entry;
      m.count++;
    }
    return entry;
  }
  function update(
    entry: Entry | undefined,
    patch: Partial<Pick<OverviewAction, "kind" | "status" | "toolName">>,
  ): boolean {
    if (!entry?.live) return false;
    const current = entry.action;
    const kind = patch.kind ?? current.kind;
    const status = patch.status ?? current.status;
    // Time fields are owned here: `at` never moves, and the end is written once
    // even if a later terminal update changes the status again.
    const endedAt = current.endedAt ??
      (current.status === "active" && status !== "active" ? stamp() : undefined);
    const toolName = patch.toolName ?? current.toolName;
    if (kind === current.kind && status === current.status &&
      toolName === current.toolName && endedAt === current.endedAt) return false;
    entry.action = Object.freeze({
      id: current.id, kind, status,
      ...(toolName ? { toolName } : {}),
      at: current.at,
      ...(endedAt !== undefined ? { endedAt } : {}),
    });
    if (current.endedAt === undefined && endedAt !== undefined) noteActivity(endedAt);
    return true;
  }
  function close(m: Member, status: "done" | "error", includeCompaction = false): boolean {
    let changed = false;
    for (const entry of entries(m)) {
      if (entry.action.status === "active" && (includeCompaction || entry.action.kind !== "compacting"))
        changed = update(entry, { status }) || changed;
    }
    return changed;
  }
  function resetMessage(m: Member): void {
    m.blocks.clear();
    m.evicted = { thinking: -1, output: -1, tool: -1 };
    m.messageClosed = false;
  }
  function resetProcess(m: Member): void {
    resetMessage(m);
    m.tools.clear();
    m.dead = false;
    m.ended = false;
  }
  function compaction(m: Member, active: boolean, error = false, confirmedEnd = false): boolean {
    if (active) {
      if (m.compacting || m.dead) return false;
      m.compacting = true;
      m.compactionEnded = false;
      m.compaction = append(m, "compacting", "active");
      return true;
    }
    if (!m.compacting) {
      if (!confirmedEnd || m.compactionEnded || m.dead) return false;
      m.compactionEnded = true;
      append(m, "compacting", error ? "error" : "done");
      return true;
    }
    m.compacting = false;
    m.compactionEnded = true;
    update(m.compaction, { status: error ? "error" : "done" });
    m.compaction = undefined;
    // The live compaction flag changed even if its old trail entry was evicted.
    return true;
  }
  function execution(m: Member, event: MemberRpcEvent | RpcMessage, end: boolean): boolean {
    const id = toolId(event.toolCallId);
    const existing = id ? m.tools.get(id) : undefined;
    if (end) return update(existing, { status: failed(event) ? "error" : existing?.action.status === "error" ? "error" : "done" });
    const name = shortToolName(event.toolName);
    if (existing) return update(existing, { kind: classify(event.toolName), ...(name ? { toolName: name } : {}) });
    const entry = append(m, classify(event.toolName), "active", name);
    if (id) {
      entry.toolId = id;
      m.tools.set(id, entry);
    }
    return true;
  }

  return {
    onEvent(name, event) {
      if (!isMemberRpcEvent(event)) return false;
      const type = event.type;
      // get_state is member-side evidence. get_session_stats is not: its query
      // runs while dispatch temporarily reserves the logical compacting state.
      if (type === "response" && event.command === "get_state" && event.success !== false &&
        typeof event.data?.isCompacting === "boolean") {
        return compaction(member(name), event.data.isCompacting);
      }
      // Avoid allocating member state for unrecognized or malformed events.
      if (!["agent_start", "agent_end", "message_start", "message_update", "message_end",
        "tool_execution_start", "tool_execution_end", "process_exit", "process_error",
        "process_start", "process_started", "compaction_start", "compaction_end",
        "auto_compaction_start", "auto_compaction_end"].includes(type)) return false;
      const m = member(name);
      if (type === "compaction_start" || type === "auto_compaction_start") return compaction(m, true);
      if (type === "compaction_end" || type === "auto_compaction_end") {
        const error = failed(event);
        // An end notification alone does not prove compaction ran. pi can emit
        // failure-only ends without a start; only a committed summary repairs a
        // missed start. Observed starts/operational edges still close normally.
        const confirmedEnd = !error && typeof event.result?.summary === "string";
        return compaction(m, false, error, confirmedEnd);
      }
      if (type === "process_exit" || type === "process_error") {
        if (m.dead) return false;
        const normal = type === "process_exit" && [0, 143, null].includes(event.exitCode ?? null);
        close(m, normal ? "done" : "error", true);
        closeTurn(m);
        m.blocks.clear();
        m.tools.clear();
        m.compacting = false;
        m.compaction = undefined;
        m.compactionEnded = false;
        m.compactionTurn = false;
        m.dead = m.ended = m.messageClosed = true;
        append(m, normal ? "stopped" : "crashed", normal ? "done" : "error");
        return true;
      }
      if (type === "process_start" || type === "process_started") {
        const changed = close(m, "done", true);
        closeTurn(m);
        resetProcess(m);
        m.compacting = m.compactionEnded = m.compactionTurn = false;
        m.compaction = undefined;
        return changed;
      }
      // A dead process cannot start a run: its late, in-flight events must not
      // resurrect the member or open a turn nothing will ever close. Only a real
      // restart (process_start/process_started, emitted by the starter) revives it.
      if (m.dead) return false;
      if (type === "agent_start") {
        const changed = close(m, "done");
        resetProcess(m);
        m.compactionTurn = m.compacting;
        openTurn(m);
        return changed;
      }
      if (m.ended) return false;
      if (type === "agent_end") {
        m.ended = m.messageClosed = true;
        const changed = close(m, "done");
        closeTurn(m);
        if (m.compacting || m.compactionTurn) return changed;
        append(m, "complete", "done");
        return true;
      }
      if (type === "tool_execution_start" || type === "tool_execution_end") return execution(m, event, type === "tool_execution_end");
      if (type === "message_start") {
        if (event.message?.role && event.message.role !== "assistant") return false;
        const changed = closeMessage(m);
        resetMessage(m);
        return changed;
      }
      if (type === "message_end") {
        if (event.message?.role === "toolResult") return execution(m, event.message, true);
        if (event.message?.role && event.message.role !== "assistant") return false;
        m.messageClosed = true;
        return closeMessage(m);
      }
      if (type !== "message_update" || m.messageClosed) return false;
      const d = event.assistantMessageEvent;
      if (!d || typeof d.type !== "string") return false;
      const index = d.contentIndex;
      if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) return false;
      if (d.type === "toolcall_start" || d.type === "toolcall_delta" || d.type === "toolcall_end") {
        // RPC strips partial on streaming updates. If no ID is observable, wait
        // for toolcall_end/tool_execution_start rather than guessing by position.
        const call = d.toolCall ?? d.partial?.content?.[index];
        const id = toolId(d.toolCallId ?? call?.id);
        const key = `tool:${index}`;
        if (!id || m.tools.has(id) || m.blocks.has(key) || index <= m.evicted.tool) return false;
        const entry = append(m, "tool", "active", shortToolName(call?.name));
        entry.toolId = id;
        entry.blockKey = key;
        entry.blockKind = "tool";
        entry.blockIndex = index;
        m.blocks.set(key, entry);
        m.tools.set(id, entry);
        return true;
      }
      const kind: BlockKind | undefined = typeof d.type === "string" && d.type.startsWith("thinking_") ? "thinking"
        : typeof d.type === "string" && d.type.startsWith("text_") ? "output" : undefined;
      if (!kind || !["start", "delta", "end"].includes(d.type.slice(d.type.lastIndexOf("_") + 1))) return false;
      const key = `${kind}:${index}`;
      const old = m.blocks.get(key);
      if (d.type.endsWith("_end")) return old?.action.status === "active" ? update(old, { status: "done" }) : false;
      if (old || index <= m.evicted[kind]) return false;
      const entry = append(m, kind, "active");
      entry.blockKey = key;
      entry.blockKind = kind;
      entry.blockIndex = index;
      m.blocks.set(key, entry);
      return true;
    },
    getRecentActions(name) {
      const m = members.get(name);
      return m ? Object.freeze(entries(m).map(entry => entry.action)) : EMPTY;
    },
    isCompacting(name) { return members.get(name)?.compacting ?? false; },
    getTimelineInfo(name) {
      const m = members.get(name);
      if (!m) return EMPTY_TIMELINE;
      // Truncation moves the trusted horizon to the oldest surviving record;
      // without it, observation is trusted from the first event we ever saw.
      const truncated = m.totalCount > m.count;
      const oldest = m.count > 0 ? m.ring[m.head]!.action.at : undefined;
      const knownFrom = truncated && oldest !== undefined ? oldest : m.firstObservedAt;
      return Object.freeze({
        knownFrom,
        truncated,
        turns: Object.freeze(m.turns.map(turn => Object.freeze([turn.start, turn.end] as const))),
        ...(m.turnStart !== undefined ? { openTurnStart: m.turnStart } : {}),
      });
    },
    getLastActivityAt() { return lastActivityAt; },
    syncMembers(names) {
      const keep = new Set(names);
      for (const name of members.keys()) if (!keep.has(name)) members.delete(name);
    },
    // Session-level reset. `lastStamp` stays monotonic on purpose: a store never
    // lets its clock run backwards, not even across a clear.
    clear() { members.clear(); lastActivityAt = undefined; },
    markCompacting(name, active) { return compaction(member(name), active); },
  };

  function closeMessage(m: Member): boolean {
    let changed = false;
    for (const entry of m.blocks.values())
      if (entry.action.status === "active" && entry.blockKind !== "tool") changed = update(entry, { status: "done" }) || changed;
    return changed;
  }
}
