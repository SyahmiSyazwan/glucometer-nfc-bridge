/**
 * GlucoNavii NFC Data Parser
 *
 * Parses raw FeliCa memory block data from the SD Biosensor GlucoNavii NFC
 * glucometer into structured glucose readings.
 *
 * ────────────────────────────────────────────────────────────────────────
 * IMPORTANT: The exact memory layout of the GlucoNavii NFC is proprietary
 * to SD Biosensor. This parser uses heuristic analysis of the raw block
 * data to extract glucose readings. The format documented here is based
 * on reverse-engineering and may need adjustment.
 *
 * Known FeliCa Lite-S memory layout (generic):
 *   Block 0:      Device/manufacturer info (may contain model identifier)
 *   Block 1–2:    Configuration / header (may contain reading count, unit)
 *   Block 3–13:   Data blocks (glucose readings)
 *
 * Typical glucose reading encoding (per reading, varies by vendor):
 *   - 2 bytes: glucose value (uint16, big-endian or little-endian)
 *   - 1 byte:  event/meal flag (0=general, 1=fasting, 2=pre, 3=post, 4=bed)
 *   - 5 bytes: timestamp (year-2000, month, day, hour, minute)
 *   - remaining: checksum or padding
 *
 * Since the exact format is unknown, this parser tries multiple strategies:
 *   1. Look for known SD Biosensor header patterns
 *   2. Scan for plausible glucose values (10–600 mg/dL)
 *   3. Try to extract timestamps that make sense
 *   4. Return raw hex if parsing fails (for manual analysis)
 * ────────────────────────────────────────────────────────────────────────
 */

import { GLUCONAVII, bytesToHex, classifyGlucoseReading } from '../utils/constants';

/**
 * Parse GlucoNavii FeliCa block data into glucose readings
 *
 * @param {string[]} blockHexStrings - Array of hex strings ("ab cd ef ...") per block
 * @param {Object} tag - Raw NFC tag object (for additional metadata)
 * @returns {{ readings: Object[], deviceMeta: Object, parseInfo: Object }}
 */
export function parseGlucoNaviiBlocks(blockHexStrings, tag = null) {
  if (!blockHexStrings || blockHexStrings.length === 0) {
    return { readings: [], deviceMeta: {}, parseInfo: { error: 'No blocks to parse' } };
  }

  // Convert hex strings to byte arrays
  const blocks = blockHexStrings.map((hexStr) =>
    hexStr
      .trim()
      .split(/\s+/)
      .map((h) => parseInt(h, 16))
  );

  const parseInfo = {
    totalBlocks: blocks.length,
    strategies: [],
    rawPreview: blockHexStrings.slice(0, 3),
  };

  let deviceMeta = {
    model: 'GlucoNavii NFC',
    manufacturer: 'SD Biosensor',
    unit: 'mg/dL',
  };

  // ─── Strategy 1: SD Biosensor specific header detection ────────
  let readings = tryParseSDBI(blocks, parseInfo);
  if (readings.length > 0) {
    parseInfo.strategies.push('sdbi_header');
    return { readings, deviceMeta, parseInfo };
  }

  // ─── Strategy 2: Fixed-size record scan ────────────────────────
  // Assume each reading is 8 bytes: [value_hi, value_lo, event, year, month, day, hour, min]
  readings = tryParseFixedRecords(blocks, parseInfo);
  if (readings.length > 0) {
    parseInfo.strategies.push('fixed_records');
    return { readings, deviceMeta, parseInfo };
  }

  // ─── Strategy 3: Heuristic glucose value scan ──────────────────
  // Scan all blocks for any 2-byte sequences that look like glucose values
  readings = tryParseHeuristic(blocks, parseInfo);
  if (readings.length > 0) {
    parseInfo.strategies.push('heuristic');
    return { readings, deviceMeta, parseInfo };
  }

  // ─── Strategy 4: Return raw blocks for manual analysis ─────────
  parseInfo.strategies.push('raw_fallback');
  parseInfo.parsingFailed = true;
  parseInfo.hint =
    'Could not detect glucose data format. Raw blocks are preserved ' +
    'for manual analysis. Please share the raw block data with the ' +
    'development team to improve the parser.';

  // Return raw block data as "readings" for the web app to display
  return {
    readings: blocks.map((block, idx) => ({
      id: `raw-${idx}`,
      value: 0,
      event: 0,
      timestamp: null,
      raw: bytesToHex(block),
      blockNumber: idx,
      isRawBlock: true,
    })),
    deviceMeta,
    parseInfo,
  };
}

// ═══════════════════════════════════════════════════════════════════════
// Strategy 1: SD Biosensor specific header detection
// ═══════════════════════════════════════════════════════════════════════

function tryParseSDBI(blocks, parseInfo) {
  const readings = [];

  // Check block 0 for SD Biosensor identifier
  if (blocks.length === 0) return readings;

  const block0 = blocks[0];

  // Look for "SDBI" signature or known SD Biosensor patterns
  // SDBI = 0x53, 0x44, 0x42, 0x49
  const hasSDBI =
    block0[0] === 0x53 &&
    block0[1] === 0x44 &&
    block0[2] === 0x42 &&
    block0[3] === 0x49;

  // Also check for alternative header patterns
  const hasMagic = block0[0] === 0xAA || block0[0] === 0x55 || block0[0] === 0xA5;

  if (!hasSDBI && !hasMagic) {
    // Try alternate: check if block 0 looks like a data header
    // Some devices put reading count in block 0 or 1
    parseInfo.block0Preview = bytesToHex(block0);
    return readings;
  }

  parseInfo.headerDetected = hasSDBI ? 'SDBI' : `magic_0x${block0[0].toString(16)}`;

  // If SDBI header detected, try parsing data blocks
  // Typical SDBI layout:
  //   Block 0: Header [SDBI + version + reading_count(2 bytes) + unit + ...]
  //   Block 1: Config [thresholds, etc.]
  //   Block 2+: Data records

  let readingCount = 0;
  let dataStartBlock = 2;

  if (hasSDBI) {
    // Bytes 4-5: reading count (little-endian)
    readingCount = block0[4] | (block0[5] << 8);
    // Byte 6: unit (0 = mg/dL, 1 = mmol/L)
    const unit = block0[6];
    parseInfo.detectedUnit = unit === 1 ? 'mmol/L' : 'mg/dL';
    parseInfo.detectedCount = readingCount;
  }

  // Parse data blocks
  for (let i = dataStartBlock; i < blocks.length; i++) {
    const block = blocks[i];
    // Each block (16 bytes) could contain 2 readings of 8 bytes each
    for (let offset = 0; offset < 16; offset += 8) {
      if (offset + 8 > block.length) break;

      const reading = parseReadingBytes(block, offset);
      if (reading) {
        readings.push(reading);
      }

      // Stop if we've read expected count
      if (readingCount > 0 && readings.length >= readingCount) break;
    }
    if (readingCount > 0 && readings.length >= readingCount) break;
  }

  return readings;
}

// ═══════════════════════════════════════════════════════════════════════
// Strategy 2: Fixed-size record scan
// ═══════════════════════════════════════════════════════════════════════

function tryParseFixedRecords(blocks, parseInfo) {
  const readings = [];

  // Skip first 1-2 blocks (likely header/config)
  const dataStartBlock = blocks.length > 2 ? 2 : (blocks.length > 1 ? 1 : 0);

  for (let i = dataStartBlock; i < blocks.length; i++) {
    const block = blocks[i];

    // Try 8-byte records (2 per block)
    for (let offset = 0; offset < 16; offset += 8) {
      if (offset + 8 > block.length) break;
      const reading = parseReadingBytes(block, offset);
      if (reading) {
        readings.push(reading);
      }
    }
  }

  // Validate: we should have a reasonable number of readings
  // and they should have plausible values
  if (readings.length >= 1) {
    const plausible = readings.filter(
      (r) => r.value >= GLUCONAVII.GLUCOSE_RANGE.min && r.value <= GLUCONAVII.GLUCOSE_RANGE.max
    );
    if (plausible.length >= readings.length * 0.5) {
      return plausible;
    }
  }

  return [];
}

// ═══════════════════════════════════════════════════════════════════════
// Strategy 3: Heuristic glucose value scan
// ═══════════════════════════════════════════════════════════════════════

function tryParseHeuristic(blocks, parseInfo) {
  const readings = [];
  const MIN_VALUE = GLUCONAVII.GLUCOSE_RANGE.min;
  const MAX_VALUE = GLUCONAVII.GLUCOSE_RANGE.max;

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];

    // Scan every 2-byte position for plausible glucose values
    for (let offset = 0; offset < block.length - 1; offset++) {
      // Try big-endian
      const valueBE = (block[offset] << 8) | block[offset + 1];
      // Try little-endian
      const valueLE = block[offset] | (block[offset + 1] << 8);

      // Check if either looks like a glucose value
      let value = null;
      let endian = null;

      if (valueBE >= MIN_VALUE && valueBE <= MAX_VALUE) {
        value = valueBE;
        endian = 'BE';
      } else if (valueLE >= MIN_VALUE && valueLE <= MAX_VALUE) {
        value = valueLE;
        endian = 'LE';
      }

      if (value !== null) {
        // Try to extract a timestamp following the value
        const timestamp = tryExtractTimestamp(block, offset + 2);

        readings.push({
          id: `heuristic-${i}-${offset}`,
          value,
          event: 0, // Unknown
          timestamp: timestamp ? timestamp.toISOString() : null,
          raw: bytesToHex(block.slice(offset, Math.min(offset + 8, block.length))),
          source: `block${i}:${offset}:${endian}`,
          isHeuristic: true,
        });

        // Skip ahead to avoid overlapping matches
        offset += 7;
      }
    }
  }

  // Deduplicate very similar readings (same value within 2 mg/dL at same time)
  const deduped = [];
  for (const reading of readings) {
    const isDuplicate = deduped.some(
      (r) =>
        Math.abs(r.value - reading.value) <= 2 &&
        r.timestamp === reading.timestamp
    );
    if (!isDuplicate) {
      deduped.push(reading);
    }
  }

  return deduped;
}

// ═══════════════════════════════════════════════════════════════════════
// Common helper: parse 8-byte reading record
// ═══════════════════════════════════════════════════════════════════════

/**
 * Try to parse 8 bytes as a glucose reading record
 *
 * Expected format (hypothesized for GlucoNavii):
 *   Byte 0-1: Glucose value (uint16)
 *   Byte 2:   Event/meal flag
 *   Byte 3:   Year (offset from 2000)
 *   Byte 4:   Month (1–12)
 *   Byte 5:   Day (1–31)
 *   Byte 6:   Hour (0–23)
 *   Byte 7:   Minute (0–59)
 *
 * @param {number[]} block - Block data
 * @param {number} offset - Starting offset
 * @returns {Object|null} Parsed reading or null
 */
function parseReadingBytes(block, offset) {
  if (offset + 8 > block.length) return null;

  // Skip all-zero or all-FF records (empty/erased)
  const slice = block.slice(offset, offset + 8);
  const allZero = slice.every((b) => b === 0x00);
  const allFF = slice.every((b) => b === 0xFF);
  if (allZero || allFF) return null;

  // Try both byte orders for glucose value
  const valueBE = (slice[0] << 8) | slice[1];
  const valueLE = slice[0] | (slice[1] << 8);

  // Determine which is more plausible
  let value = null;
  if (
    valueBE >= GLUCONAVII.GLUCOSE_RANGE.min &&
    valueBE <= GLUCONAVII.GLUCOSE_RANGE.max
  ) {
    value = valueBE;
  } else if (
    valueLE >= GLUCONAVII.GLUCOSE_RANGE.min &&
    valueLE <= GLUCONAVII.GLUCOSE_RANGE.max
  ) {
    value = valueLE;
  } else {
    return null; // Neither byte order gives a valid glucose value
  }

  // Event flag
  const event = slice[2] <= 4 ? slice[2] : 0;

  // Timestamp
  const year = slice[3];
  const month = slice[4];
  const day = slice[5];
  const hour = slice[6];
  const minute = slice[7];

  let timestamp = null;
  if (
    year >= 0 && year <= 99 &&
    month >= 1 && month <= 12 &&
    day >= 1 && day <= 31 &&
    hour >= 0 && hour <= 23 &&
    minute >= 0 && minute <= 59
  ) {
    try {
      timestamp = new Date(2000 + year, month - 1, day, hour, minute);
      // Sanity check: not in the far future
      if (timestamp > new Date(Date.now() + 86400000)) {
        timestamp = null;
      }
    } catch (e) {
      timestamp = null;
    }
  }

  return {
    id: `reading-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    value,
    event,
    timestamp: timestamp ? timestamp.toISOString() : null,
    raw: bytesToHex(slice),
    classification: classifyGlucoseReading(value),
  };
}

/**
 * Try to extract a timestamp from bytes at given position
 * @param {number[]} block
 * @param {number} offset
 * @returns {Date|null}
 */
function tryExtractTimestamp(block, offset) {
  if (offset + 5 > block.length) return null;

  const year = block[offset];
  const month = block[offset + 1];
  const day = block[offset + 2];
  const hour = block[offset + 3];
  const minute = block[offset + 4];

  if (
    year >= 0 && year <= 99 &&
    month >= 1 && month <= 12 &&
    day >= 1 && day <= 31 &&
    hour >= 0 && hour <= 23 &&
    minute >= 0 && minute <= 59
  ) {
    try {
      const date = new Date(2000 + year, month - 1, day, hour, minute);
      if (date > new Date(Date.now() + 86400000)) return null;
      return date;
    } catch (e) {
      return null;
    }
  }

  return null;
}
