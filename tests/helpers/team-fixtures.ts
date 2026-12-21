import * as encoding from "lib0/encoding";
import * as Y from "yjs";
import { TEAM_TEXT_ROOT_NAME, type TeamMemberPolicy } from "../../src/shared/protocol.js";

export const TEST_ALEX_PROFILE_ID = "00000000-0000-4000-8000-000000000001";
export const TEST_MORGAN_PROFILE_ID = "00000000-0000-4000-8000-000000000002";
export const TEST_OUTSIDER_PROFILE_ID = "00000000-0000-4000-8000-000000000099";

export const TEST_TEAM_MEMBERS: readonly [TeamMemberPolicy, TeamMemberPolicy] = Object.freeze([
  Object.freeze({
    profileId: TEST_ALEX_PROFILE_ID,
    displayName: "Alex",
    color: "#2563eb",
  }),
  Object.freeze({
    profileId: TEST_MORGAN_PROFILE_ID,
    displayName: "Morgan",
    color: "#16a34a",
  }),
] as const);

/**
 * Encodes a valid Yjs v1 binary update containing a single Y.GC struct at (clientId, clock, length)
 * with an empty DeleteSet. Used to test that client-submitted GC structs cannot bypass ownership
 * or poison another editor's clock range.
 */
export function encodeCraftedGcUpdate(clientId: number, clock: number, length: number): Uint8Array {
  const encoder = encoding.createEncoder();
  // 1 client in struct store
  encoding.writeVarUint(encoder, 1);
  // 1 struct for this client
  encoding.writeVarUint(encoder, 1);
  // clientID
  encoding.writeVarUint(encoder, clientId);
  // starting clock
  encoding.writeVarUint(encoder, clock);
  // struct info byte: 0 = GC struct in Yjs v1 encoding
  encoding.writeVarUint(encoder, 0);
  // GC length
  encoding.writeVarUint(encoder, length);
  // Empty DeleteSet (0 clients)
  encoding.writeVarUint(encoder, 0);
  return encoding.toUint8Array(encoder);
}

function buildPrependClientUpdate(clientId: number, count: number, deleteAll: boolean): Uint8Array {
  const doc = new Y.Doc({ gc: true });
  doc.clientID = clientId;
  const ytext = doc.getText(TEAM_TEXT_ROOT_NAME);
  doc.transact(() => {
    for (let i = 0; i < count; i += 1) {
      // Prepending at index 0 is O(1) in Yjs and creates 1 unmerged Y.Item per character.
      ytext.insert(0, "x");
    }
  });
  if (deleteAll) {
    doc.transact(() => {
      ytext.delete(0, count);
    });
  }
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return update;
}

export type FragmentedCheckpointFixture = {
  checkpoint: Uint8Array;
  textBytes: number;
  structCount: number;
  clientCount: number;
  buildMs: number;
};

/**
 * Deterministically builds a genuine, high-struct-count fragmented Yjs v13 plain-text checkpoint
 * near the 8 MiB binary ceiling while remaining strictly within the 256 KiB UTF-8 text cap.
 * Uses O(N) prepend-at-0 + full-delete client updates merged via Y.mergeUpdates to avoid quadratic
 * Yjs random-offset insertion cost.
 */
export function buildFragmentedNearCeilingCheckpoint(options: {
  targetBytes: number;
  liveTextBytes?: number;
  baseClientId?: number;
}): FragmentedCheckpointFixture {
  const t0 = Date.now();
  const liveTextBytes = options.liveTextBytes ?? 240_000;
  const baseClientId = options.baseClientId ?? 50_000;
  const liveChunkSize = 24_000;
  const deletedChunkSize = 25_000;

  const updates: Uint8Array[] = [];
  let structCount = 0;
  let nextClientId = baseClientId;

  let remainingLive = liveTextBytes;
  while (remainingLive > 0) {
    const count = Math.min(liveChunkSize, remainingLive);
    updates.push(buildPrependClientUpdate(nextClientId, count, false));
    structCount += count;
    remainingLive -= count;
    nextClientId += 1;
  }

  let approxBytes = updates.reduce((sum, u) => sum + u.byteLength, 0);
  while (approxBytes < options.targetBytes) {
    const delUpdate = buildPrependClientUpdate(nextClientId, deletedChunkSize, true);
    updates.push(delUpdate);
    structCount += deletedChunkSize;
    approxBytes += delUpdate.byteLength;
    nextClientId += 1;
  }

  const checkpoint = Y.mergeUpdates(updates);
  return {
    checkpoint,
    textBytes: liveTextBytes,
    structCount,
    clientCount: updates.length,
    buildMs: Date.now() - t0,
  };
}
