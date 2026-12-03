import { describe, it, expect, vi } from "vitest";
import {
  NFCV_BLOCK_SIZE,
  NFCV_BLOCK_ATTEMPTS,
  NFCV_BLOCK_RETRY_DELAYS_MS,
  NFCV_READ_PASSES,
  NFCV_PASS_SETTLE_DELAYS_MS,
  TAG_READ_INCOMPLETE_PREFIX,
  incompleteTagReadMessage,
  isIncompleteTagRead,
  ndefReadCoverage,
  readNfcVImage,
} from "@/lib/nfcvImage";
import {
  wrapNdefForTag,
  parseNdefRecords,
  buildMediaNdefRecord,
  buildNdefMessageTlv,
  buildType2Cc,
} from "@/lib/ndef";
import { generateOpenPrintTagBinary } from "@/lib/openprinttag";
import { decodeFromNdefRecords, OPENPRINTTAG_MIME } from "@/lib/tagCodecs";

// ── Fixtures ────────────────────────────────────────────────────────

const SLIX2_BLOCKS = 80;

/** A tag's whole memory: `bytes` at the start, 0x00 after. */
function tagMemory(bytes: Uint8Array, blocks = SLIX2_BLOCKS): Uint8Array {
  const mem = new Uint8Array(blocks * NFCV_BLOCK_SIZE);
  mem.set(bytes);
  return mem;
}

const PRUSAMENT_CBOR = generateOpenPrintTagBinary({
  materialName: "PLA Prusa Galaxy Black",
  brandName: "Prusament",
  materialType: "PLA",
  color: "#3d3e3d",
  density: 1.24,
  diameter: 1.75,
  nozzleTemp: 230,
  nozzleTempFirstLayer: 215,
  bedTemp: 60,
  bedTempFirstLayer: 60,
  weightGrams: 1000,
  actualWeightGrams: 1004,
  emptySpoolWeight: 193,
  countryOfOrigin: "CZ",
  spoolUid: "2acc21072a",
  dryingTemperature: 45,
  dryingTime: 360,
  transmissionDistance: 0.3,
  optTags: [16, 23],
  consumedWeight: 120,
});

/** OpenPrintTag as this app (and the Prusament factory) lays it out: the NDEF
 *  message is padded to span the tag, so the terminator is its last byte. */
const OPT_TAG = tagMemory(wrapNdefForTag(PRUSAMENT_CBOR, 320));
const OPT_TAG_WITH_URL = tagMemory(
  wrapNdefForTag(PRUSAMENT_CBOR, 320, "https://prusament.com/spool/?spoolId=2acc21072a"),
);

/** A short NDEF message near the start of an otherwise empty tag. */
const SHORT_NDEF_TAG = tagMemory(
  new Uint8Array([
    0xe1, 0x40, 0x28, 0x01,
    ...buildNdefMessageTlv(buildMediaNdefRecord(OPENPRINTTAG_MIME, PRUSAMENT_CBOR)),
  ]),
);

/** NULL TLVs and an unrelated TLV ahead of the NDEF message. */
const LEADING_TLVS_TAG = tagMemory(
  new Uint8Array([
    0xe1, 0x40, 0x28, 0x01,
    0x00, 0x00, // NULL TLVs
    0x01, 0x03, 0xaa, 0xbb, 0xcc, // some other TLV, 3-byte value
    ...buildNdefMessageTlv(buildMediaNdefRecord("text/plain", new Uint8Array([1, 2, 3, 4, 5]))),
  ]),
);

/** What SLIX2 Erase leaves: a CC and a terminator, no NDEF message. */
const ERASED_TAG = tagMemory(new Uint8Array([0xe1, 0x40, 0x28, 0x01, 0xfe]));

/** Never formatted: all zeros. */
const BLANK_TAG = tagMemory(new Uint8Array(0));

/** A capability container this app does not parse. */
const FOREIGN_CC_TAG = tagMemory(new Uint8Array([0xe2, 0x40, 0x28, 0x01, 0x03, 0x02, 0xd0, 0x00]));

/** A CC followed by nothing but NULL TLVs. */
const NO_NDEF_TAG = tagMemory(new Uint8Array([0xe1, 0x40, 0x28, 0x01]));

const ALL_TAGS: Record<string, Uint8Array> = {
  OPT_TAG,
  OPT_TAG_WITH_URL,
  SHORT_NDEF_TAG,
  LEADING_TLVS_TAG,
  ERASED_TAG,
  BLANK_TAG,
  FOREIGN_CC_TAG,
  NO_NDEF_TAG,
};

/** Everything a caller can observe from an image: the records and the decoded
 *  tag, or the error text. */
function outcome(image: Uint8Array, ccOffset = 0): unknown {
  try {
    const records = parseNdefRecords(image, ccOffset);
    return {
      records: records.map((r) => ({ tnf: r.tnf, type: r.type, payload: Array.from(r.payload) })),
      decoded: JSON.stringify(decodeFromNdefRecords(records), (_k, v) =>
        v instanceof Uint8Array ? Array.from(v) : v,
      ),
    };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

/** The image a reader holds after reading only the first `cut` bytes. */
function readPrefix(full: Uint8Array, cut: number): Uint8Array {
  const partial = new Uint8Array(full.length);
  partial.set(full.subarray(0, cut));
  return partial;
}

/** Offset just past the NDEF message TLV whose header starts at `tlvAt`. */
function ndefEndOf(image: Uint8Array, tlvAt: number): number {
  expect(image[tlvAt]).toBe(0x03);
  return image[tlvAt + 1] === 0xff
    ? tlvAt + 4 + ((image[tlvAt + 2] << 8) | image[tlvAt + 3])
    : tlvAt + 2 + image[tlvAt + 1];
}

// ── ndefReadCoverage ────────────────────────────────────────────────

describe("ndefReadCoverage", () => {
  it("agrees with parseNdefRecords at every cut point of every fixture", () => {
    // The property the read path relies on: once coverage says "complete",
    // the unread tail cannot change anything a caller sees.
    for (const [name, full] of Object.entries(ALL_TAGS)) {
      const expected = outcome(full);
      for (let cut = 0; cut <= full.length; cut++) {
        if (!ndefReadCoverage(readPrefix(full, cut), cut).complete) continue;
        expect(outcome(readPrefix(full, cut)), `${name} cut at byte ${cut}`).toEqual(expected);
      }
    }
  });

  it("is complete exactly from the end of the NDEF message on", () => {
    // Guards the property test above against passing vacuously.
    for (const [full, tlvAt] of [
      [OPT_TAG, 4],
      [OPT_TAG_WITH_URL, 4],
      [SHORT_NDEF_TAG, 4],
      [LEADING_TLVS_TAG, 11],
    ] as const) {
      const end = ndefEndOf(full, tlvAt);
      expect(ndefReadCoverage(readPrefix(full, end - 1), end - 1)).toEqual({
        complete: false,
        neededBytes: end,
      });
      expect(ndefReadCoverage(readPrefix(full, end), end)).toEqual({ complete: true });
    }
  });

  it("needs the whole of a tag-spanning OpenPrintTag message, padding included", () => {
    // The auxiliary region (consumed weight) lives in that tail on a factory
    // tag, so a read that stops inside it is not good enough.
    const end = ndefEndOf(OPT_TAG, 4);
    expect(end).toBe(315);
    const afterMainMap = 4 + 4 + 3 + OPENPRINTTAG_MIME.length + PRUSAMENT_CBOR.length + 8;
    expect(afterMainMap).toBeLessThan(end);
    expect(ndefReadCoverage(readPrefix(OPT_TAG, afterMainMap), afterMainMap).complete).toBe(false);
  });

  it("flags every partial read that produced the GH #1252 error", () => {
    const culprits: number[] = [];
    for (let block = 1; block < SLIX2_BLOCKS; block++) {
      const cut = block * NFCV_BLOCK_SIZE;
      const result = outcome(readPrefix(OPT_TAG, cut)) as { error?: string };
      if (result.error !== "CBOR decode: missing break byte for indefinite map") continue;
      culprits.push(block);
      expect(ndefReadCoverage(readPrefix(OPT_TAG, cut), cut).complete).toBe(false);
    }
    // The symptom is reachable from the old zero-filled tail at all.
    expect(culprits.length).toBeGreaterThan(0);
  });

  it("flags the partial reads that used to look like a blank tag", () => {
    // "No NDEF TLV" is the auto-read's and the write probe's BLANK signal.
    const cut = NFCV_BLOCK_SIZE; // only block 0 was read
    expect(outcome(readPrefix(OPT_TAG, cut))).toEqual({ error: "No NDEF TLV found in tag data" });
    expect(ndefReadCoverage(readPrefix(OPT_TAG, cut), cut)).toEqual({
      complete: false,
      neededBytes: null,
    });
  });

  it("treats a fully read image as complete whatever it holds", () => {
    for (const full of Object.values(ALL_TAGS)) {
      expect(ndefReadCoverage(full, full.length)).toEqual({ complete: true });
      // A caller reporting more than the image holds is clamped, not trusted.
      expect(ndefReadCoverage(full, full.length + 64)).toEqual({ complete: true });
    }
  });

  it("needs the capability container's first byte", () => {
    expect(ndefReadCoverage(OPT_TAG, 0)).toEqual({ complete: false, neededBytes: null });
    expect(ndefReadCoverage(BLANK_TAG, 0)).toEqual({ complete: false, neededBytes: null });
  });

  it("accepts a blank or foreign tag from the CC byte alone", () => {
    expect(ndefReadCoverage(readPrefix(BLANK_TAG, 1), 1)).toEqual({ complete: true });
    expect(ndefReadCoverage(readPrefix(FOREIGN_CC_TAG, 4), 4)).toEqual({ complete: true });
  });

  it("accepts an erased tag once the terminator was read", () => {
    expect(ndefReadCoverage(readPrefix(ERASED_TAG, 4), 4)).toEqual({
      complete: false,
      neededBytes: null,
    });
    expect(ndefReadCoverage(readPrefix(ERASED_TAG, 5), 5)).toEqual({ complete: true });
  });

  it("cannot conclude 'no NDEF message' from NULL TLVs it ran out of", () => {
    expect(ndefReadCoverage(readPrefix(NO_NDEF_TAG, 40), 40)).toEqual({
      complete: false,
      neededBytes: null,
    });
  });

  it("waits for a TLV header split across the read boundary", () => {
    // 1-byte length: tag read, length not yet.
    expect(ndefReadCoverage(readPrefix(SHORT_NDEF_TAG, 5), 5)).toEqual({
      complete: false,
      neededBytes: null,
    });
    // 3-byte length (FF hi lo): every byte of it is needed.
    expect(OPT_TAG[5]).toBe(0xff);
    for (const cut of [6, 7]) {
      expect(ndefReadCoverage(readPrefix(OPT_TAG, cut), cut)).toEqual({
        complete: false,
        neededBytes: null,
      });
    }
    expect(ndefReadCoverage(readPrefix(OPT_TAG, 8), 8)).toEqual({
      complete: false,
      neededBytes: 315,
    });
  });

  it("skips an unrelated TLV and stops inside one it cannot skip yet", () => {
    // Cut inside the unrelated TLV's value: the NDEF TLV is still unseen.
    expect(ndefReadCoverage(readPrefix(LEADING_TLVS_TAG, 9), 9)).toEqual({
      complete: false,
      neededBytes: null,
    });
    const end = ndefEndOf(LEADING_TLVS_TAG, 11);
    expect(ndefReadCoverage(readPrefix(LEADING_TLVS_TAG, 13), 13)).toEqual({
      complete: false,
      neededBytes: end,
    });
  });

  it("honors a Type 2 capability container offset", () => {
    const record = buildMediaNdefRecord("text/plain", new Uint8Array(40).fill(7));
    const type2 = tagMemory(
      new Uint8Array([
        0x04, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x00, 0x00, 0x00,
        ...buildType2Cc(144),
        ...buildNdefMessageTlv(record),
      ]),
      45,
    );
    const end = ndefEndOf(type2, 16);
    const expected = outcome(type2, 12);
    expect((expected as { records: unknown[] }).records).toHaveLength(1);

    expect(ndefReadCoverage(readPrefix(type2, 12), 12, 12)).toEqual({
      complete: false,
      neededBytes: null,
    });
    expect(ndefReadCoverage(readPrefix(type2, end - 1), end - 1, 12)).toEqual({
      complete: false,
      neededBytes: end,
    });
    expect(ndefReadCoverage(readPrefix(type2, end), end, 12)).toEqual({ complete: true });
    expect(outcome(readPrefix(type2, end), 12)).toEqual(expected);
  });
});

// ── readNfcVImage ───────────────────────────────────────────────────

type Fault = "fail" | "short" | "ok";

/**
 * A reader over `memory`. `faults(block, attempt)` decides each call's fate,
 * where `attempt` counts the calls made for that block so far (0-based).
 */
function fakeReader(memory: Uint8Array, faults: (block: number, attempt: number) => Fault = () => "ok") {
  const attempts = new Map<number, number>();
  const calls: number[] = [];
  const readBlock = async (block: number): Promise<Uint8Array> => {
    const attempt = attempts.get(block) ?? 0;
    attempts.set(block, attempt + 1);
    calls.push(block);
    const data = memory.subarray(block * NFCV_BLOCK_SIZE, (block + 1) * NFCV_BLOCK_SIZE);
    const fault = faults(block, attempt);
    if (fault === "fail") throw new Error(`Read block ${block} failed: SW=6401`);
    if (fault === "short") return data.subarray(0, 2);
    return data;
  };
  return { readBlock, calls, attemptsFor: (block: number) => attempts.get(block) ?? 0 };
}

/** The service's rule: MLEN (CC byte 2) is memory / 8, capped at 80 blocks,
 *  and an unusable MLEN (a blank tag's 0) falls back to the SLIX2 size. */
const blockCountFor = (block0: Uint8Array) => Math.min((block0[2] || 40) * 2, SLIX2_BLOCKS);

function harness(memory: Uint8Array, faults?: (block: number, attempt: number) => Fault) {
  const reader = fakeReader(memory, faults);
  const sleep = vi.fn<(ms: number) => Promise<void>>(async () => {});
  const log = vi.fn<(message: string) => void>();
  const read = () => readNfcVImage({ readBlock: reader.readBlock, blockCountFor, sleep, log });
  return { ...reader, sleep, log, read };
}

describe("readNfcVImage", () => {
  it("reads every block once when nothing fails", async () => {
    const h = harness(OPT_TAG);
    const image = await h.read();
    expect(Array.from(image)).toEqual(Array.from(OPT_TAG));
    expect(h.calls).toEqual(Array.from({ length: SLIX2_BLOCKS }, (_, i) => i));
    expect(h.sleep).not.toHaveBeenCalled();
    expect(h.log).not.toHaveBeenCalled();
    expect(decodeFromNdefRecords(parseNdefRecords(image, 0))?.materialName).toBe(
      "PLA Prusa Galaxy Black",
    );
  });

  it("retries a block that fails, then carries on in the same pass", async () => {
    const h = harness(OPT_TAG, (block, attempt) => (block === 37 && attempt < 2 ? "fail" : "ok"));
    const image = await h.read();
    expect(Array.from(image)).toEqual(Array.from(OPT_TAG));
    expect(h.attemptsFor(37)).toBe(3);
    expect(h.attemptsFor(0)).toBe(1); // no second pass
    expect(h.sleep.mock.calls.map((c) => c[0])).toEqual([...NFCV_BLOCK_RETRY_DELAYS_MS]);
  });

  it("treats a short answer as a failed read, not as data", async () => {
    // The old loop copied the two bytes and left the rest of the block 0x00.
    const h = harness(OPT_TAG, (block, attempt) => (block === 20 && attempt === 0 ? "short" : "ok"));
    const image = await h.read();
    expect(Array.from(image)).toEqual(Array.from(OPT_TAG));
    expect(h.attemptsFor(20)).toBe(2);
  });

  it("uses only one block's worth of an over-long answer", async () => {
    const reader = fakeReader(OPT_TAG);
    const image = await readNfcVImage({
      // Each answer drags the next block's bytes along with it.
      readBlock: async (block) =>
        OPT_TAG.subarray(block * NFCV_BLOCK_SIZE, (block + 2) * NFCV_BLOCK_SIZE),
      blockCountFor,
    });
    expect(Array.from(image)).toEqual(Array.from(OPT_TAG));
    expect(reader.calls).toEqual([]);
  });

  it("re-reads the whole tag when a block inside the NDEF message stays unreadable (GH #1252)", async () => {
    // A spool still being lowered onto the reader: block 40 is out of reach
    // for the whole first pass, then the tag has settled.
    const h = harness(OPT_TAG, (block, attempt) =>
      block === 40 && attempt < NFCV_BLOCK_ATTEMPTS ? "fail" : "ok",
    );
    const image = await h.read();
    expect(Array.from(image)).toEqual(Array.from(OPT_TAG));
    // Pass 2 started over at block 0 rather than resuming at block 40.
    expect(h.attemptsFor(0)).toBe(2);
    expect(h.attemptsFor(39)).toBe(2);
    expect(h.attemptsFor(41)).toBe(1);
    expect(h.sleep.mock.calls.map((c) => c[0])).toEqual([
      ...NFCV_BLOCK_RETRY_DELAYS_MS,
      NFCV_PASS_SETTLE_DELAYS_MS[0],
    ]);
    expect(h.log).toHaveBeenCalledTimes(1);
    expect(h.log.mock.calls[0][0]).toContain("block 40 of 80");
    expect(h.log.mock.calls[0][0]).toContain("pass 2 of 3");
  });

  it("fails with a message naming the block when no pass completes", async () => {
    const h = harness(OPT_TAG, (block) => (block === 40 ? "fail" : "ok"));
    await expect(h.read()).rejects.toThrow(
      "Tag read incomplete: the reader lost the tag at block 40 of 80 " +
        "(Read block 40 failed: SW=6401). Hold the tag flat and still on the reader, then try again.",
    );
    expect(h.attemptsFor(40)).toBe(NFCV_READ_PASSES * NFCV_BLOCK_ATTEMPTS);
    expect(h.attemptsFor(0)).toBe(NFCV_READ_PASSES);
    expect(h.attemptsFor(41)).toBe(0); // never read past the gap
    expect(h.log).toHaveBeenCalledTimes(NFCV_READ_PASSES - 1);
  });

  it("never returns a partial image for any block inside the NDEF message", async () => {
    // Every cut the old loop turned into a CBOR error, a blank tag or a
    // decode with its tail missing is now a read failure.
    const lastNdefBlock = Math.floor((ndefEndOf(OPT_TAG, 4) - 1) / NFCV_BLOCK_SIZE);
    for (let lost = 1; lost <= lastNdefBlock; lost++) {
      const h = harness(OPT_TAG, (block) => (block === lost ? "fail" : "ok"));
      const error = await h.read().then(
        () => null,
        (err: Error) => err.message,
      );
      expect(error, `block ${lost}`).not.toBeNull();
      expect(isIncompleteTagRead(error as string), `block ${lost}`).toBe(true);
    }
  });

  it("accepts a pass that stops past the NDEF message", async () => {
    // A capability container that claims more memory than the tag has: the
    // blocks that fail hold nothing the parser reads.
    const h = harness(OPT_TAG, (block) => (block === 79 ? "fail" : "ok"));
    const image = await h.read();
    expect(Array.from(image)).toEqual(Array.from(OPT_TAG));
    expect(h.attemptsFor(79)).toBe(NFCV_BLOCK_ATTEMPTS);
    expect(h.attemptsFor(0)).toBe(1);
    expect(h.log).not.toHaveBeenCalled();

    const short = harness(SHORT_NDEF_TAG, (block) => (block >= 60 ? "fail" : "ok"));
    expect(outcome(await short.read())).toEqual(outcome(SHORT_NDEF_TAG));
    expect(short.attemptsFor(0)).toBe(1);
  });

  it("accepts a blank or erased tag whose later blocks do not answer", async () => {
    const blank = harness(BLANK_TAG, (block) => (block >= 2 ? "fail" : "ok"));
    expect(outcome(await blank.read())).toEqual({
      error: "Blank or unformatted NFC tag (no NDEF data)",
    });
    const erased = harness(ERASED_TAG, (block) => (block >= 2 ? "fail" : "ok"));
    expect(outcome(await erased.read())).toEqual({
      error: "No NDEF TLV found before terminator",
    });
  });

  it("rethrows the reader's own error when block 0 never answers", async () => {
    // "No ISO 15693 tag here": callers that try another tag type next rely
    // on this text staying as the reader reported it.
    const h = harness(OPT_TAG, (block) => (block === 0 ? "fail" : "ok"));
    await expect(h.read()).rejects.toThrow("Read block 0 failed: SW=6401");
    expect(h.calls).toEqual(Array(NFCV_BLOCK_ATTEMPTS).fill(0));
    expect(h.log).not.toHaveBeenCalled();
  });

  it("reports a short block 0 as a failed read of block 0", async () => {
    const h = harness(OPT_TAG, (block) => (block === 0 ? "short" : "ok"));
    await expect(h.read()).rejects.toThrow("Read block 0 failed: short answer (2 of 4 bytes)");
  });

  it("counts a block 0 that stops answering on a later pass", async () => {
    // The tag left the field between passes.
    const h = harness(OPT_TAG, (block, attempt) => {
      if (block === 12) return "fail";
      return block === 0 && attempt > 0 ? "fail" : "ok";
    });
    await expect(h.read()).rejects.toThrow(
      "Tag read incomplete: the reader lost the tag at block 0 of 80 (Read block 0 failed: SW=6401).",
    );
    expect(h.attemptsFor(12)).toBe(NFCV_BLOCK_ATTEMPTS); // only the first pass got that far
    expect(h.log.mock.calls.map((c) => c[0])).toEqual([
      expect.stringContaining("block 12 of 80"),
      expect.stringContaining("block 0 of 80"),
    ]);
  });

  it("reads at least one block whatever the block count says", async () => {
    for (const count of [0, -3, Number.NaN, 0.4]) {
      const reader = fakeReader(OPT_TAG);
      const image = await readNfcVImage({
        readBlock: reader.readBlock,
        blockCountFor: () => count,
      });
      expect(Array.from(image)).toEqual(Array.from(OPT_TAG.subarray(0, NFCV_BLOCK_SIZE)));
      expect(reader.calls).toEqual([0]);
    }
  });

  it("works without a log sink and waits out the default delays", async () => {
    // Real timers: 20 + 60 ms of block retries, then one 300 ms settle.
    const reader = fakeReader(OPT_TAG, (block, attempt) =>
      block === 3 && attempt < NFCV_BLOCK_ATTEMPTS ? "fail" : "ok",
    );
    const started = Date.now();
    const image = await readNfcVImage({ readBlock: reader.readBlock, blockCountFor });
    expect(Array.from(image)).toEqual(Array.from(OPT_TAG));
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
  });

  it("quotes a failure that is not an Error", async () => {
    const sleep = vi.fn(async () => {});
    await expect(
      readNfcVImage({
        readBlock: async (block) => {
          if (block === 5) throw "card removed";
          return OPT_TAG.subarray(block * NFCV_BLOCK_SIZE, (block + 1) * NFCV_BLOCK_SIZE);
        },
        blockCountFor,
        sleep,
      }),
    ).rejects.toThrow("the reader lost the tag at block 5 of 80 (card removed)");
  });
});

// ── The error text ──────────────────────────────────────────────────

describe("incompleteTagReadMessage", () => {
  const message = incompleteTagReadMessage(37, 80, "Read block 37 failed: SW=6401");

  it("is recognized by isIncompleteTagRead", () => {
    expect(message.startsWith(TAG_READ_INCOMPLETE_PREFIX)).toBe(true);
    expect(isIncompleteTagRead(message)).toBe(true);
    expect(isIncompleteTagRead("CBOR decode: missing break byte for indefinite map")).toBe(false);
    expect(isIncompleteTagRead("Read block 0 failed: SW=6a81")).toBe(false);
  });

  it("matches none of the substrings callers use to classify a tag", () => {
    // electron/main.ts (auto-read), the detail page's write probe and
    // NfcService (detectTag, setReadOnly) branch on these. A partial read
    // must reach none of them: three of them mean "blank, safe to write".
    for (const marker of [
      "Cannot connect to tag",
      "Blank or unformatted",
      "No NDEF",
      "Invalid CC magic",
      "Tag data too short",
      "truncated",
    ]) {
      expect(message).not.toContain(marker);
    }
  });
});
