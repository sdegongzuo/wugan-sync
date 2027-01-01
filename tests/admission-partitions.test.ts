import { expect, it } from "vitest";
import { sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { evictAttachment } from "../src/sync/attachments";
import { Cycle } from "../src/sync/cycle";
import { SyncEngine } from "../src/sync/engine";
import { initFreshEpochDevice } from "../src/sync/epoch-fresh-init";
import { loadEpochTreeAtFrontier } from "../src/sync/epoch-root";
import { sameLogicalRow } from "../src/sync/logical-reduce";
import {
  activateCutover,
  memDisk,
  openFreshE2Device,
  setupE1Vault,
} from "./epoch-round2-helpers";

it.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])(
  "同一认证历史的全部分批边界与完整回放一致 reverse=%s interleaved=%s",
  async (reverse, interleaved) => {
    const v = await setupE1Vault();
    const p = "p.dat";
    v.disk.files.set(p, { data: utf8("root"), mtimeMs: 1 });
    await v.engine.push(p, utf8("root"), 1);
    const cut = await activateCutover(v, "matrix");
    const { remote } = v;
    const { session } = await openFreshE2Device(
      remote,
      cut.finalCardJson,
      "matrix"
    );
    async function open() {
      const state = await StateStore.open(crypto.randomUUID());
      const disk = memDisk();
      const engine = await SyncEngine.open(remote, state, session, disk);
      await initFreshEpochDevice({
        engine,
        verifyLocalDiskEmpty: async () => !disk.files.size,
      });
      return { engine, state, disk };
    }
    const a = await open(),
      b = await open(),
      c = await open();
    for (const [i, d] of (reverse ? [c, b, a] : [a, b, c]).entries()) {
      const deviceId = "00000000-0000-4000-8000-00000000000" + (i + 1);
      await d.state.commit({ metaPut: { deviceId } });
      d.engine.deviceId = deviceId;
    }
    const write = (d: typeof a, value: string) => async () => {
      const data = utf8(value);
      d.disk.files.set(p, { data, mtimeMs: 2 });
      await d.engine.pushResolution(p, data, 2);
    };
    const remove = (d: typeof a) => async () => {
      d.disk.files.delete(p);
      await d.engine.change({ kind: "delete", path: p });
    };
    const events = interleaved
      ? [write(b, "B"), write(a, "A"), remove(b), write(c, "C"), remove(c)]
      : [
          write(b, "B"),
          write(c, reverse ? "C" : "B"),
          write(a, "A"),
          remove(reverse ? b : c),
          remove(reverse ? c : b),
        ];
    const expected = interleaved
      ? [[b], [a, b], [a], [a, c], [a]]
      : [[b], [b, c], [a, b, c], [a, reverse ? c : b], [a]];
    const observers = [];
    for (let mask = 0; mask < 2 ** (events.length - 1); mask++)
      for (const absent of [false, true]) {
        const d = await open();
        if (absent) await evictAttachment(d.engine, p);
        observers.push({ ...d, mask, absent });
      }
    for (const [i, send] of events.entries()) {
      await send();
      const tree = await loadEpochTreeAtFrontier({
        remote,
        session,
        state: a.state,
      });
      const live = tree.livePuts.get(p) ?? [];
      expect(new Set(live.map((x) => x.lastCommit.deviceId))).toEqual(
        new Set(expected[i].map((d) => d.engine.deviceId))
      );
      for (const d of observers) {
        if (i !== events.length - 1 && !(d.mask & (1 << i))) continue;
        const label = JSON.stringify({
          reverse,
          mask: d.mask,
          absent: d.absent,
          i,
        });
        await d.engine.pull();
        const row = d.state.files.get(p);
        if (!row) throw new Error(label);
        expect(
          live.some((x) => sameLogicalRow(row, x)),
          label
        ).toBe(true);
        const versions = new Set(live.map((x) => x.lastCommit.deviceId));
        expect(d.state.conflicts.size, label).toBe(versions.size - 1);
        const represented = new Set([row.lastCommit.deviceId]);
        for (const conflict of d.state.conflicts.values()) {
          expect(conflict.mode, label).toBe("converged");
          represented.add(conflict.current.deviceId);
          represented.add(conflict.other.deviceId);
        }
        expect(represented, label).toEqual(versions);
        if (live.length === 1) {
          expect(d.state.conflicts.size, label).toBe(0);
          expect(sameLogicalRow(row, tree.files.get(p)), label).toBe(true);
        }
        const seen = await d.state.getSeen();
        for (const [id, n] of Object.entries(tree.frontier))
          expect(seen?.[id] ?? 0, label).toBe(n);
        expect(d.disk.files.has(p), label).toBe(!d.absent);
        if (d.absent)
          expect(
            (await d.state.getAttachmentState()).entries[p]?.plainSha256,
            label
          ).toBe(row.blob.plainSha256);
        else
          expect(await sha256(d.disk.files.get(p)!.data), label).toBe(
            row.blob.plainSha256
          );
        if (i === events.length - 1) {
          await new Cycle(d.engine, d.disk).run(new AbortController().signal);
          expect(
            sameLogicalRow(d.state.files.get(p), tree.files.get(p)),
            label
          ).toBe(true);
          d.state.close();
        }
      }
    }
  },
  180000
);
