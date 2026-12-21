import * as Y from "yjs";
import type { Awareness } from "y-protocols/awareness";
import type { SanitizedTeamPresence } from "./protocol.js";

export type ProjectedAwarenessState = {
  user: {
    name: string;
    color: string;
    colorLight: string;
  };
  cursor?: {
    anchor: Y.RelativePosition;
    head: Y.RelativePosition;
  };
  instanceId: string;
  epoch: number;
  leaseSeq: number;
  updatedAtMs: number;
  expiresAtMs: number;
};

export interface TeamAwarenessAdapter {
  syncFromServer(params: {
    doc: Y.Doc;
    ytext: Y.Text;
    localEpoch: number;
    entries: readonly SanitizedTeamPresence[];
    includeSelf?: boolean;
  }): {
    appliedClientIds: readonly number[];
    unresolvedClientIds: readonly number[];
    removedClientIds: readonly number[];
  };
  clearRemote(): void;
  getProjectedClientIds(): readonly number[];
  destroy(): void;
}

function hexColorToLightRgba(hex: string): string {
  const match = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(hex);
  if (!match) {
    return "rgba(37, 99, 235, 0.25)";
  }
  const r = Number.parseInt(match[1]!, 16);
  const g = Number.parseInt(match[2]!, 16);
  const b = Number.parseInt(match[3]!, 16);
  return `rgba(${r}, ${g}, ${b}, 0.25)`;
}

function base64ToUint8Array(base64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(base64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function tryResolveAnchorOnText(
  base64: string,
  doc: Y.Doc,
  ytext: Y.Text,
): Y.RelativePosition | null {
  try {
    const bytes = base64ToUint8Array(base64);
    const rel = Y.decodeRelativePosition(bytes);
    const abs = Y.createAbsolutePositionFromRelativePosition(rel, doc);
    if (abs === null || abs.type !== ytext) {
      return null;
    }
    return rel;
  } catch {
    return null;
  }
}

export function createTeamAwarenessAdapter(awareness: Awareness): TeamAwarenessAdapter {
  const projectedClientIds = new Set<number>();

  function emitChanges(added: number[], updated: number[], removed: number[]): void {
    if (added.length === 0 && updated.length === 0 && removed.length === 0) {
      return;
    }
    const payload = { added, updated, removed };
    awareness.emit("change", [payload, "server-presence"]);
    awareness.emit("update", [payload, "server-presence"]);
  }

  return {
    syncFromServer(params: {
      doc: Y.Doc;
      ytext: Y.Text;
      localEpoch: number;
      entries: readonly SanitizedTeamPresence[];
      includeSelf?: boolean;
    }) {
      const includeSelf = params.includeSelf ?? false;
      const nextClientIds = new Set<number>();
      const added: number[] = [];
      const updated: number[] = [];
      const removed: number[] = [];
      const appliedClientIds: number[] = [];
      const unresolvedClientIds: number[] = [];

      for (const entry of params.entries) {
        if (entry.epoch !== params.localEpoch) {
          continue;
        }
        if (!includeSelf && entry.isSelf) {
          continue;
        }
        const clientId = entry.awarenessClientId;
        if (clientId === awareness.clientID) {
          continue;
        }

        nextClientIds.add(clientId);

        let resolvedCursor: { anchor: Y.RelativePosition; head: Y.RelativePosition } | undefined;
        if (entry.selection !== null) {
          const anchor = tryResolveAnchorOnText(
            entry.selection.anchorBase64,
            params.doc,
            params.ytext,
          );
          const head = tryResolveAnchorOnText(
            entry.selection.headBase64,
            params.doc,
            params.ytext,
          );
          if (anchor !== null && head !== null) {
            resolvedCursor = { anchor, head };
          } else {
            // Delay/hide unresolvable anchor rather than guessing an index.
            unresolvedClientIds.push(clientId);
          }
        }

        const projected: ProjectedAwarenessState = {
          user: {
            name: entry.displayName,
            color: entry.color,
            colorLight: hexColorToLightRgba(entry.color),
          },
          ...(resolvedCursor !== undefined ? { cursor: resolvedCursor } : {}),
          instanceId: entry.instanceId,
          epoch: entry.epoch,
          leaseSeq: entry.leaseSeq,
          updatedAtMs: entry.updatedAtMs,
          expiresAtMs: entry.expiresAtMs,
        };

        const existed = projectedClientIds.has(clientId);
        awareness.states.set(clientId, projected);
        projectedClientIds.add(clientId);
        appliedClientIds.push(clientId);
        if (existed) {
          updated.push(clientId);
        } else {
          added.push(clientId);
        }
      }

      for (const existingId of [...projectedClientIds]) {
        if (!nextClientIds.has(existingId)) {
          projectedClientIds.delete(existingId);
          awareness.states.delete(existingId);
          removed.push(existingId);
        }
      }

      emitChanges(added, updated, removed);

      return {
        appliedClientIds,
        unresolvedClientIds,
        removedClientIds: removed,
      };
    },

    clearRemote(): void {
      const removed: number[] = [];
      for (const clientId of [...projectedClientIds]) {
        projectedClientIds.delete(clientId);
        awareness.states.delete(clientId);
        removed.push(clientId);
      }
      emitChanges([], [], removed);
    },

    getProjectedClientIds(): readonly number[] {
      return [...projectedClientIds];
    },

    destroy(): void {
      this.clearRemote();
    },
  };
}
