/**
 * Assembling an NFC-V / ISO 15693 (SLIX2) tag image block by block (GH #1252).
 *
 * The reader hands the tag over four bytes at a time, so one image is ~80
 * separate radio exchanges. Any of them can fail while the tag is still being
 * lowered onto the reader, which is exactly when the present-edge auto-read
 * starts. The read loop used to give up on the first block that failed twice
 * and return the image anyway, its unread tail left at 0x00. Everything
 * downstream then judged a tag that was only partly there:
 *
 *   - cut inside the CBOR main map: "CBOR decode: missing break byte for
 *     indefinite map" (the #1252 report) or "unexpected end of data";
 *   - cut before the NDEF TLV: "No NDEF TLV found", which the auto-read and
 *     the write probe both treat as a BLANK tag, so a factory tag was offered
 *     for writing with no overwrite prompt;
 *   - cut after the main map: a clean decode with the auxiliary region
 *     (consumed weight) silently missing.
 *
 * This module owns that loop so it can be tested without a reader (`electron/`
 * has no test file). Three rules:
 *
 *   1. A block is tried {@link NFCV_BLOCK_ATTEMPTS} times, and an answer
 *      shorter than a block counts as a failure. A short answer used to be
 *      copied as-is, leaving zeros with no error at all.
 *   2. A pass that stops early is accepted only when everything the NDEF
 *      parser will look at was read ({@link ndefReadCoverage}). A tag whose
 *      capability container claims more memory than it has still reads fine:
 *      the blocks that fail lie past its NDEF message.
 *   3. Otherwise the tag is read again FROM BLOCK 0 after a pause, up to
 *      {@link NFCV_READ_PASSES} passes, and then the read fails with a message
 *      that names the block. It never resumes mid-image: the tag in the field
 *      after a pause may be a different one, and splicing two tags is the
 *      silent corruption this module exists to remove.
 *
 * Pure apart from the injected block reader and sleep. No Node or DOM types.
 */

/** Bytes in one ISO 15693 block on the tags this app reads. */
export const NFCV_BLOCK_SIZE = 4;

/** Tries per block before the pass gives up on it. */
export const NFCV_BLOCK_ATTEMPTS = 3;

/** Pause before the 2nd and 3rd try of a block (ms). */
export const NFCV_BLOCK_RETRY_DELAYS_MS: readonly number[] = [20, 60];

/** Whole-tag passes before the read fails. */
export const NFCV_READ_PASSES = 3;

/**
 * Pause before the 2nd and 3rd pass (ms). Long enough for a tag that was
 * still moving to come to rest; three passes plus these stay well inside the
 * 15 s IPC timeout on `nfc-read-tag`.
 */
export const NFCV_PASS_SETTLE_DELAYS_MS: readonly number[] = [300, 700];

/**
 * Leading text of the error thrown for a read that could not be completed.
 * Callers match on it ({@link isIncompleteTagRead}) to keep such a read from
 * being classified as a blank or foreign tag.
 */
export const TAG_READ_INCOMPLETE_PREFIX = "Tag read incomplete";

/** Whether `message` is the error {@link readNfcVImage} throws for a partial read. */
export function isIncompleteTagRead(message: string): boolean {
  return message.startsWith(TAG_READ_INCOMPLETE_PREFIX);
}

/**
 * The user-facing error for a read that never completed. It is shown verbatim
 * in the NFC read dialog, so it says what to do. It also carries the block and
 * the reader's own failure text, which is the only on-device evidence a bug
 * report can include.
 */
export function incompleteTagReadMessage(
  failedBlock: number,
  totalBlocks: number,
  cause: string,
): string {
  return (
    `${TAG_READ_INCOMPLETE_PREFIX}: the reader lost the tag at block ${failedBlock} of ` +
    `${totalBlocks} (${cause}). Hold the tag flat and still on the reader, then try again.`
  );
}

export type NdefReadCoverage =
  | { complete: true }
  /** `neededBytes` is the end of the NDEF message when its TLV header was
   *  read, null when the read stopped before the header could be found. */
  | { complete: false; neededBytes: number | null };

const COVERED: NdefReadCoverage = { complete: true };

/**
 * Whether the first `bytesRead` bytes of `image` are enough for
 * `parseNdefRecords(image, ccOffset)` to return exactly what it would return
 * for the fully read tag. `image` is full-size; bytes from `bytesRead` on were
 * never read and hold 0x00.
 *
 * This walks the same TLV chain as `parseNdefRecords` (src/lib/ndef.ts), bounded
 * by what was read instead of by the buffer, and must be kept in step with it.
 * `tests/nfcvImage.test.ts` checks the two against each other at every cut
 * point of several images.
 */
export function ndefReadCoverage(
  image: Uint8Array,
  bytesRead: number,
  ccOffset = 0,
): NdefReadCoverage {
  const read = Math.min(bytesRead, image.length);
  if (read >= image.length) return COVERED;
  // The capability container's first byte was never read.
  if (read <= ccOffset) return { complete: false, neededBytes: null };
  // Not an NDEF tag (blank, or a foreign CC). The parser decides that from
  // this one byte, so nothing after it matters.
  if (image[ccOffset] !== 0xe1) return COVERED;

  let offset = ccOffset + 4;
  for (;;) {
    if (offset >= read) return { complete: false, neededBytes: null };
    const tlvTag = image[offset++];
    // Terminator TLV: the parser stops here whatever follows.
    if (tlvTag === 0xfe) return COVERED;
    // NULL TLV: one byte, no length.
    if (tlvTag === 0x00) continue;

    if (offset >= read) return { complete: false, neededBytes: null };
    let tlvLen: number;
    if (image[offset] === 0xff) {
      // 3-byte length: FF hi lo.
      if (offset + 3 > read) return { complete: false, neededBytes: null };
      tlvLen = (image[offset + 1] << 8) | image[offset + 2];
      offset += 3;
    } else {
      tlvLen = image[offset++];
    }

    const end = offset + tlvLen;
    if (tlvTag === 0x03) {
      // The NDEF message. Every record, and so everything a codec decodes,
      // lies inside [offset, end).
      return end <= read ? COVERED : { complete: false, neededBytes: end };
    }
    // Some other TLV: skip its value and keep looking.
    offset = end;
  }
}

export interface NfcVReadOptions {
  /** ISO 15693 Read Single Block. Resolves the block's bytes (no status
   *  word), rejects when the reader reports a failure. */
  readBlock: (blockNum: number) => Promise<Uint8Array>;
  /** How many blocks to read, from the tag's own block 0 (its capability
   *  container). Values below 1 are treated as 1. */
  blockCountFor: (block0: Uint8Array) => number;
  /** Injected in tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Diagnostic sink for retries; the service logs these to the console. */
  log?: (message: string) => void;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function causeOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** One block, tried up to {@link NFCV_BLOCK_ATTEMPTS} times. Rejects with the
 *  last failure's own text. */
async function readBlockWithRetry(
  opts: NfcVReadOptions,
  sleep: (ms: number) => Promise<void>,
  blockNum: number,
): Promise<Uint8Array> {
  let lastCause = "";
  for (let attempt = 0; attempt < NFCV_BLOCK_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(NFCV_BLOCK_RETRY_DELAYS_MS[attempt - 1]);
    try {
      const data = await opts.readBlock(blockNum);
      if (data.length >= NFCV_BLOCK_SIZE) return data;
      lastCause =
        `Read block ${blockNum} failed: short answer ` +
        `(${data.length} of ${NFCV_BLOCK_SIZE} bytes)`;
    } catch (err) {
      lastCause = causeOf(err);
    }
  }
  throw new Error(lastCause);
}

interface PassFailure {
  block: number;
  totalBlocks: number;
  cause: string;
}

/**
 * Read a whole NFC-V tag image (capability container at byte 0).
 *
 * Resolves an image of `blockCountFor(block0)` blocks in which everything the
 * NDEF parser reads is real tag data. Rejects with
 * {@link incompleteTagReadMessage} when no pass got that far.
 *
 * A failure of block 0 on the FIRST pass is rethrown as the reader reported
 * it ("Read block 0 failed: SW=…"): nothing has answered yet, so this is "no
 * ISO 15693 tag here", and the callers that fall through to another tag type
 * rely on that error staying as it is.
 */
export async function readNfcVImage(opts: NfcVReadOptions): Promise<Uint8Array> {
  const sleep = opts.sleep ?? defaultSleep;
  let failure: PassFailure | null = null;

  for (let pass = 0; pass < NFCV_READ_PASSES; pass++) {
    if (failure) {
      opts.log?.(
        `block ${failure.block} of ${failure.totalBlocks} unreadable (${failure.cause}); ` +
          `re-reading the tag, pass ${pass + 1} of ${NFCV_READ_PASSES}`,
      );
      await sleep(NFCV_PASS_SETTLE_DELAYS_MS[pass - 1]);
    }

    let block0: Uint8Array;
    try {
      block0 = await readBlockWithRetry(opts, sleep, 0);
    } catch (err) {
      if (!failure) throw err;
      failure = { block: 0, totalBlocks: failure.totalBlocks, cause: causeOf(err) };
      continue;
    }

    const totalBlocks = Math.max(1, Math.floor(opts.blockCountFor(block0)) || 1);
    const image = new Uint8Array(totalBlocks * NFCV_BLOCK_SIZE);
    image.set(block0.subarray(0, NFCV_BLOCK_SIZE), 0);
    let bytesRead = NFCV_BLOCK_SIZE;
    let stopped: PassFailure | null = null;

    for (let i = 1; i < totalBlocks; i++) {
      try {
        const data = await readBlockWithRetry(opts, sleep, i);
        image.set(data.subarray(0, NFCV_BLOCK_SIZE), i * NFCV_BLOCK_SIZE);
        bytesRead = (i + 1) * NFCV_BLOCK_SIZE;
      } catch (err) {
        stopped = { block: i, totalBlocks, cause: causeOf(err) };
        break;
      }
    }

    // A pass that stopped early still counts when the unread tail is past
    // everything the parser reads (a CC that over-states the tag's memory).
    if (!stopped || ndefReadCoverage(image, bytesRead).complete) return image;
    failure = stopped;
  }

  // The loop only falls out after a pass recorded a failure.
  const last = failure as PassFailure;
  throw new Error(incompleteTagReadMessage(last.block, last.totalBlocks, last.cause));
}
