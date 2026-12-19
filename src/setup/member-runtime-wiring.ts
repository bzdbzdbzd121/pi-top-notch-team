import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AutoCompactRuntime } from "../channel/auto-compact";
import type { DispatchSleepGate } from "../channel/event-handler";
import type { Router } from "../channel/router";
import type { ResponseWaiter } from "../channel/response-waiter";
import type { TlWaitGate } from "../channel/tl-wait-gate";
import { createMemberRunTracker, type MemberRunTracker } from "../channel/member-run-tracker";
import type { MemberOperationalState, TeamContext } from "../session/context";
import { getSessionState } from "../session/state";
import { syncActiveManifest } from "../session/manifest";
import type { TeamSettings } from "../settings/settings";
import type { MemberProcessConfig, MemberProcessHandle } from "../process/member-process";
import { createMemberSleepRegistry, type MemberSleepRegistry } from "../process/member-sleep";
import { createMemberWakeService, type MemberWakeService } from "../process/member-wake";
import { createIdleReleaseService, type IdleReleaseService } from "../process/idle-release";
import { queryMemberRuntimeState } from "../process/member-session";
import { buildMemberConfig } from "./member-lifecycle";

export interface MemberRuntimeWiring {
  memberRunTracker: MemberRunTracker;
  sleepRegistry: MemberSleepRegistry;
  sleepGate: DispatchSleepGate;
  readonly wakeService: MemberWakeService | null;
  setWakeService(service: MemberWakeService | null): void;
}

/**
 * 成员休眠运行时装配（阶段 6 从 index.ts 拆出）：运行生命周期跟踪器、
 * 休眠登记表、晚绑定的发送层休眠拦截门。状态由本控制器单一持有。
 */
export function createMemberRuntimeWiring(pi: ExtensionAPI): MemberRuntimeWiring {
  const memberRunTracker = createMemberRunTracker();
  const sleepRegistry = createMemberSleepRegistry({
    onOutboxOverflow: (name, dropped) => {
      try {
        pi.sendMessage({
          customType: "team-route",
          content:
            `⚠ 成员 "${name}" 的待发消息已超过上限，最旧的一条被丢弃（来自 ${dropped.message.from}）。` +
            `唤醒可能持续失败，请检查该成员状态。`,
          display: true,
        });
      } catch {
        /* fail-open */
      }
    },
  });
  // 唤醒服务晚于 message channel 创建（它需要 router 做重放），因此发送层通过
  // 这个晚绑定适配器拿拦截能力：会话开始前恒返回 false（旧行为）。
  let wakeService: MemberWakeService | null = null;
  const sleepGate: DispatchSleepGate = {
    interceptDispatch: (receiver, message) =>
      wakeService?.interceptDispatch(receiver, message) ?? false,
  };
  return {
    memberRunTracker,
    sleepRegistry,
    sleepGate,
    get wakeService() {
      return wakeService;
    },
    setWakeService(service) {
      wakeService = service;
    },
  };
}

export interface IdleReleaseWiringDeps {
  teamCtx: TeamContext;
  getEffectiveSettings: () => TeamSettings;
  memberOpsStates: Map<string, MemberOperationalState>;
  lastPendingCorrId: Map<string, string>;
  coalescer: NonNullable<Parameters<typeof createIdleReleaseService>[0]["coalescer"]>;
  autoCompact: AutoCompactRuntime;
  tlWaitGate: TlWaitGate;
  sleepRegistry: MemberSleepRegistry;
  notifyTl: (text: string) => void;
  notifyUser: (text: string) => void;
  onReleased: () => void;
}

/** 闲置成员自动释放扫描器装配（阶段 6 从 index.ts 拆出）。 */
export function createIdleReleaseWiring(deps: IdleReleaseWiringDeps): IdleReleaseService {
  return createIdleReleaseService({
    getSession: () => {
      const session = getSessionState();
      return {
        active: session.active,
        sessionId: session.sessionId ?? undefined,
        members: session.teamDefinition?.members.map((m) => m.name) ?? [],
      };
    },
    getSettings: () => deps.getEffectiveSettings(),
    getHandle: (name) => deps.teamCtx.getHandle(name),
    memberOpsStates: deps.memberOpsStates,
    lastPendingCorrId: deps.lastPendingCorrId,
    coalescer: deps.coalescer,
    autoCompact: deps.autoCompact,
    tlWaitGate: deps.tlWaitGate,
    registry: deps.sleepRegistry,
    probe: (handle) => queryMemberRuntimeState(handle),
    notifyTl: deps.notifyTl,
    notifyUser: deps.notifyUser,
    markManifestReleased: (name) => syncActiveManifest({ releasedMember: name }),
    onReleased: deps.onReleased,
  });
}

export interface WakeWiringDeps {
  teamCtx: TeamContext;
  memberOpsStates: Map<string, MemberOperationalState>;
  responseWaiter: ResponseWaiter;
  lastPendingCorrId: Map<string, string>;
  router: Router;
  sleepRegistry: MemberSleepRegistry;
  buildContext: () => {
    tlCurrentModel: string | undefined;
    tlThinkingLevel: string | undefined;
    lookupSupportedThinkingLevels: (modelRef: string) => readonly string[] | undefined;
    settings: TeamSettings;
  };
  createTrackedMember: (config: MemberProcessConfig) => MemberProcessHandle;
  notifyTl: (text: string) => void;
  onWoken: () => void;
}

/** 单飞唤醒服务装配（阶段 6 从 index.ts 拆出）。 */
export function createWakeWiring(deps: WakeWiringDeps): MemberWakeService {
  return createMemberWakeService({
    getSession: () => {
      const session = getSessionState();
      return { active: session.active, sessionId: session.sessionId ?? undefined };
    },
    registry: deps.sleepRegistry,
    getHandle: (name) => deps.teamCtx.getHandle(name),
    memberOpsStates: deps.memberOpsStates,
    buildConfig: (name, resumeSessionFile) => {
      const context = deps.buildContext();
      const config = buildMemberConfig(name, getSessionState(), {
        tlCurrentModel: context.tlCurrentModel,
        tlThinkingLevel: context.tlThinkingLevel,
        lookupSupportedThinkingLevels: context.lookupSupportedThinkingLevels,
        settings: context.settings,
      });
      return config
        ? { ...config, ...(resumeSessionFile ? { resumeSessionFile } : {}) }
        : null;
    },
    createMember: (config) => {
      const handle = deps.createTrackedMember(config);
      deps.teamCtx.setHandle(config.name, handle);
      return handle;
    },
    queryState: (handle) => queryMemberRuntimeState(handle, 5000),
    syncManifestStarted: (name, pid) => syncActiveManifest({ startedMember: { name, pid } }),
    notifyTl: deps.notifyTl,
    cancelWait: (name, corrId, reason) => {
      if (!corrId) return;
      deps.responseWaiter.resolveIfWaiting(corrId, name, reason);
      // 值比较：同成员更新过的 corrId 不得被误删（与等待收尾一致）。
      if (deps.lastPendingCorrId.get(name) === corrId) deps.lastPendingCorrId.delete(name);
    },
    redispatch: (receiver, message) => deps.router.route({ ...message, to: receiver }),
    onWoken: deps.onWoken,
  });
}
