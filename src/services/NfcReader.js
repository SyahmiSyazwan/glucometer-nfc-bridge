/**
 * NFC Reader for SD Biosensor GlucoNavii NFC Glucometer
 *
 * Protocol reverse-engineered from the original SD Biosensor (com.sdbio) app.
 *
 * The GlucoNavii NFC uses a proprietary protocol built on FeliCa (NFC-F)
 * with the following key characteristics:
 *
 *   1. HARDCODED IDm values (not the tag's actual NFCID2):
 *      - NfcF: 03 FE 11 22 33 44 55 66
 *      - NfcA: 43 10 11 22 33 44 55 66
 *
 *   2. Service code bytes: {0x00, 0x0B}
 *
 *   3. Proprietary block list format: {0x06, count, addr...}
 *
 *   4. Two communication paths:
 *      - NfcA: Commands wrapped in {0xB3, length, ...felica_cmd, 0xAA}
 *      - NfcF: Raw FeliCa frames WITH length byte (NfcF.transceive is raw)
 *
 *   5. Measurement records are 8 bytes each:
 *      [year, month, day, hour, minute, glucose_hi, glucose_lo, flags]
 *
 * The original app prefers NfcA when available, falling back to NfcF.
 */

import NfcManager, { NfcTech } from 'react-native-nfc-manager';

// Hardcoded IDm values from the original SD Biosensor app
const NFCF_IDM = [0x03, 0xFE, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66];
const NFCA_IDM = [0x43, 0x10, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66];

// Service code bytes (always {0x00, 0x0B} in the original app)
const SERVICE_CODE = [0x00, 0x0B];

// NfcA command framing
const NFCA_CMD_HEADER = 0xB3;
const NFCA_CMD_TRAILER = 0xAA;
const NFCA_CLEAR_CMD = [0xB4, 0xFF];

// Batch sizes
const NFCA_BLOCKS_PER_BATCH = 3;   // 3 blocks = 48 bytes = 6 measurements
const NFCA_MEAS_PER_BATCH = 6;
const NFCF_BLOCKS_PER_BATCH = 12;  // 12 blocks = 192 bytes = 24 measurements
const NFCF_MEAS_PER_BATCH = 24;

class NfcReader {
  /**
   * Read glucose data from GlucoNavii NFC device.
   * Tries NfcA first (like the original app), then NfcF with/without length byte.
   */
  async readGlucoNavii({ onStatus = () => {} } = {}) {
    let lastError = '';

    // ─── Attempt 1: NfcA (preferred by original SD Biosensor app) ───
    onStatus('Trying NfcA connection...');
    try {
      const result = await this._readViaNfcA(onStatus);
      if (result && result.success) return result;
      lastError = result?.error || 'NfcA returned no data';
    } catch (err) {
      lastError = `NfcA: ${err.message}`;
      console.log('[NfcReader] NfcA failed:', err.message);
      onStatus(`NfcA failed: ${err.message}`);
    } finally {
      try { await NfcManager.cancelTechnologyRequest(); } catch (e) {}
    }

    await this._delay(500);

    // ─── Attempt 2: NfcF with length byte (raw FeliCa frame) ────────
    onStatus('Trying NfcF (with length byte)...');
    try {
      const result = await this._readViaNfcF(onStatus, true);
      if (result && result.success) return result;
      lastError = result?.error || 'NfcF (with length) no data';
    } catch (err) {
      lastError = `NfcF(len): ${err.message}`;
      console.log('[NfcReader] NfcF (with length) failed:', err.message);
      onStatus(`NfcF (with length) failed: ${err.message}`);
    } finally {
      try { await NfcManager.cancelTechnologyRequest(); } catch (e) {}
    }

    await this._delay(500);

    // ─── Attempt 3: NfcF without length byte (some libs auto-add it) ─
    onStatus('Trying NfcF (without length byte)...');
    try {
      const result = await this._readViaNfcF(onStatus, false);
      if (result && result.success) return result;
      lastError = result?.error || 'NfcF (no length) no data';
    } catch (err) {
      lastError = `NfcF(nolen): ${err.message}`;
      console.log('[NfcReader] NfcF (no length) failed:', err.message);
    } finally {
      try { await NfcManager.cancelTechnologyRequest(); } catch (e) {}
    }

    return {
      success: false,
      error: `All NFC approaches failed. Last: ${lastError}`,
    };
  }

  // ═══════════════════════════════════════════════════════════════════
  // NfcA Path (preferred by original app)
  // ═══════════════════════════════════════════════════════════════════

  async _readViaNfcA(onStatus) {
    await NfcManager.requestTechnology(NfcTech.NfcA);
    const tag = await NfcManager.getTag();
    onStatus('NfcA connected. Sending clear command...');
    console.log('[NfcReader] NfcA tag:', JSON.stringify(tag, null, 2));

    // Step 1: Clear command
    const clearResp = await NfcManager.transceive(NFCA_CLEAR_CMD);
    const clearHex = this._bytesToHex(clearResp);
    console.log('[NfcReader] Clear response:', clearHex);
    onStatus(`Clear OK: ${clearHex.substring(0, 20)}...`);

    // Step 2: Device info read (2 blocks)
    onStatus('Reading device info...');
    const devInfoInner = this._buildFeliCaReadCmd(
      NFCA_IDM, 0x02, [0x06, 0x02, 0x10, 0x40]
    );
    const devInfoCmd = this._wrapNfcA(devInfoInner);
    console.log('[NfcReader] DevInfo cmd:', JSON.stringify(devInfoCmd));

    const devInfoResp = await NfcManager.transceive(devInfoCmd);
    console.log('[NfcReader] DevInfo resp len:', devInfoResp?.length,
      'first 50:', JSON.stringify(devInfoResp?.slice(0, 50)));

    if (!devInfoResp || devInfoResp.length < 46) {
      return {
        success: false,
        error: `NfcA device info too short: ${devInfoResp?.length || 0} bytes`,
      };
    }

    // NfcA response format:
    //   [status(1)] [len(1)] [0x07(1)] [IDm(8)] [SF1(1)] [SF2(1)] [numBlocks(1)]
    //   [Block0(16)] [Block1(16)]
    // Measurement count = Block0 bytes 7-8 (response offset 21-22, big-endian)
    const measureCount = (devInfoResp[21] << 8) | devInfoResp[22];
    onStatus(`Measurement count: ${measureCount}`);
    console.log('[NfcReader] Measure count:', measureCount);

    // Device ID = Block1 (16 bytes at response offset 30-45)
    const deviceId = this._bytesToHex(devInfoResp.slice(30, 46));
    onStatus(`Device ID: ${deviceId}`);

    if (measureCount === 0) {
      return {
        success: true, measurements: [], measureCount: 0,
        deviceId, techUsed: 'NfcA', tag,
      };
    }

    // Step 3: Read measurements in batches of 6
    onStatus(`Reading ${measureCount} measurements via NfcA...`);
    const measurements = await this._readMeasurementsNfcA(measureCount, onStatus);

    return {
      success: true,
      measurements,
      measureCount,
      deviceId,
      techUsed: 'NfcA',
      tag,
    };
  }

  async _readMeasurementsNfcA(totalCount, onStatus) {
    const measurements = [];
    const fullBatches = Math.floor(totalCount / NFCA_MEAS_PER_BATCH);
    const remainder = totalCount % NFCA_MEAS_PER_BATCH;
    const totalBatches = fullBatches + (remainder > 0 ? 1 : 0);

    for (let batch = 0; batch < totalBatches; batch++) {
      const batchOffset = batch * NFCA_MEAS_PER_BATCH;
      const startRec = 1 + batchOffset;
      const isLastPartial = (batch === totalBatches - 1) && remainder > 0;
      const endRec = isLastPartial
        ? (startRec + remainder)
        : (NFCA_MEAS_PER_BATCH + batchOffset);
      const measInBatch = isLastPartial ? remainder : NFCA_MEAS_PER_BATCH;

      const innerCmd = this._buildFeliCaReadCmd(
        NFCA_IDM,
        NFCA_BLOCKS_PER_BATCH,
        [0x06, 0x02,
         (startRec >> 8) & 0xFF, startRec & 0xFF,
         (endRec >> 8) & 0xFF, endRec & 0xFF]
      );
      const cmd = this._wrapNfcA(innerCmd);

      try {
        const resp = await NfcManager.transceive(cmd);
        if (batch === 0) {
          console.log('[NfcReader] NfcA batch 0 resp len:', resp?.length,
            'first 30:', JSON.stringify(resp?.slice(0, 30)));
        }

        // NfcA measurement data starts at offset 14
        for (let i = 0; i < measInBatch; i++) {
          const offset = 14 + (i * 8);
          if (offset + 7 >= resp.length) break;
          const m = this._parseMeasurement(resp, offset);
          if (m) measurements.push(m);
        }

        await this._delay(100); // original app sleeps 100ms between reads
      } catch (err) {
        console.log(`[NfcReader] NfcA batch ${batch} error:`, err.message);
        onStatus(`Batch ${batch} error: ${err.message}`);
        break;
      }

      if (batch % 5 === 0 || batch === totalBatches - 1) {
        onStatus(`Read ${measurements.length}/${totalCount} measurements`);
      }
    }

    return measurements;
  }

  // ═══════════════════════════════════════════════════════════════════
  // NfcF Path (fallback)
  // ═══════════════════════════════════════════════════════════════════

  async _readViaNfcF(onStatus, includeLengthByte) {
    await NfcManager.requestTechnology(NfcTech.NfcF);
    const tag = await NfcManager.getTag();
    const mode = includeLengthByte ? 'with length' : 'no length';
    onStatus(`NfcF connected (${mode}). Reading device info...`);
    console.log('[NfcReader] NfcF tag:', JSON.stringify(tag, null, 2));

    // Build device info read command
    const felicaCmd = this._buildFeliCaReadCmd(
      NFCF_IDM, 0x02, [0x06, 0x02, 0x10, 0x40]
    );

    let cmd;
    if (includeLengthByte) {
      cmd = [1 + felicaCmd.length, ...felicaCmd]; // prepend length byte
    } else {
      cmd = felicaCmd;
    }

    console.log('[NfcReader] NfcF DevInfo cmd:', JSON.stringify(cmd));
    const devInfoResp = await NfcManager.transceive(cmd);
    console.log('[NfcReader] NfcF DevInfo resp len:', devInfoResp?.length,
      'first 50:', JSON.stringify(devInfoResp?.slice(0, 50)));

    // Response offsets depend on whether length byte is returned
    //   With length: [len][0x07][IDm(8)][SF1][SF2][numBlk][Block0(16)][Block1(16)]
    //   Without:     [0x07][IDm(8)][SF1][SF2][numBlk][Block0(16)][Block1(16)]
    const base = includeLengthByte ? 1 : 0;
    const minLen = base + 12 + 32; // header + 2 blocks of 16

    if (!devInfoResp || devInfoResp.length < minLen) {
      return {
        success: false,
        error: `NfcF (${mode}) too short: got ${devInfoResp?.length || 0}, need ${minLen}`,
      };
    }

    // Validate response code
    if (devInfoResp[base] !== 0x07) {
      return {
        success: false,
        error: `NfcF bad resp code: 0x${devInfoResp[base].toString(16)}`,
      };
    }

    // Status flags
    const sf1 = devInfoResp[base + 9];
    const sf2 = devInfoResp[base + 10];
    if (sf1 !== 0x00 || sf2 !== 0x00) {
      return {
        success: false,
        error: `NfcF status: 0x${sf1.toString(16)},0x${sf2.toString(16)}`,
      };
    }

    // Count at Block0 bytes 7-8
    const countOff = base + 12 + 7;
    const measureCount = (devInfoResp[countOff] << 8) | devInfoResp[countOff + 1];
    onStatus(`Measurement count: ${measureCount}`);

    // Device ID at Block1
    const devIdOff = base + 12 + 16;
    const deviceId = this._bytesToHex(devInfoResp.slice(devIdOff, devIdOff + 16));
    onStatus(`Device ID: ${deviceId}`);

    if (measureCount === 0) {
      return {
        success: true, measurements: [], measureCount: 0,
        deviceId, techUsed: `NfcF (${mode})`, tag,
      };
    }

    onStatus(`Reading ${measureCount} measurements via NfcF...`);
    const measurements = await this._readMeasurementsNfcF(
      measureCount, onStatus, includeLengthByte
    );

    return {
      success: true,
      measurements,
      measureCount,
      deviceId,
      techUsed: `NfcF (${mode})`,
      tag,
    };
  }

  async _readMeasurementsNfcF(totalCount, onStatus, includeLengthByte) {
    const measurements = [];
    const fullBatches = Math.floor(totalCount / NFCF_MEAS_PER_BATCH);
    const remainder = totalCount % NFCF_MEAS_PER_BATCH;
    const totalBatches = fullBatches + (remainder > 0 ? 1 : 0);
    const base = includeLengthByte ? 1 : 0;
    const dataBase = base + 12; // after response header

    for (let batch = 0; batch < totalBatches; batch++) {
      const batchOffset = batch * NFCF_MEAS_PER_BATCH;
      const startRec = 1 + batchOffset;
      const isLastPartial = (batch === totalBatches - 1) && remainder > 0;
      const endRec = isLastPartial
        ? (startRec + remainder)
        : (NFCF_MEAS_PER_BATCH + batchOffset);
      const measInBatch = isLastPartial ? remainder : NFCF_MEAS_PER_BATCH;

      const felicaCmd = this._buildFeliCaReadCmd(
        NFCF_IDM,
        NFCF_BLOCKS_PER_BATCH,
        [0x06, NFCF_BLOCKS_PER_BATCH,
         (startRec >> 8) & 0xFF, startRec & 0xFF,
         (endRec >> 8) & 0xFF, endRec & 0xFF]
      );

      let cmd;
      if (includeLengthByte) {
        cmd = [1 + felicaCmd.length, ...felicaCmd];
      } else {
        cmd = felicaCmd;
      }

      try {
        const resp = await NfcManager.transceive(cmd);

        for (let i = 0; i < measInBatch; i++) {
          const offset = dataBase + (i * 8);
          if (offset + 7 >= resp.length) break;
          const m = this._parseMeasurement(resp, offset);
          if (m) measurements.push(m);
        }
      } catch (err) {
        console.log(`[NfcReader] NfcF batch ${batch} error:`, err.message);
        onStatus(`Batch ${batch} error: ${err.message}`);
        break;
      }

      if (batch % 3 === 0 || batch === totalBatches - 1) {
        onStatus(`Read ${measurements.length}/${totalCount} measurements`);
      }
    }

    return measurements;
  }

  // ═══════════════════════════════════════════════════════════════════
  // Command Building Helpers
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Build a FeliCa Read Without Encryption command (without length byte).
   * Format: [0x06] [IDm(8)] [0x01] [serviceCode(2)] [numBlocks] [blockList]
   */
  _buildFeliCaReadCmd(idm, numBlocks, blockList) {
    return [
      0x06,            // Read Without Encryption
      ...idm,          // IDm: 8 bytes
      0x01,            // Number of services: 1
      ...SERVICE_CODE, // Service code: {0x00, 0x0B}
      numBlocks,       // Number of blocks
      ...blockList,    // Block list (proprietary format)
    ];
  }

  /**
   * Wrap a FeliCa command in NfcA proprietary framing.
   * Format: [0xB3] [remaining_length] [inner_cmd] [0xAA]
   * remaining_length = inner_cmd.length + 2 (includes length byte + trailer)
   */
  _wrapNfcA(innerCmd) {
    const remainingLength = innerCmd.length + 2;
    return [NFCA_CMD_HEADER, remainingLength, ...innerCmd, NFCA_CMD_TRAILER];
  }

  // ═══════════════════════════════════════════════════════════════════
  // Measurement Parsing
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Parse a single 8-byte measurement record.
   *
   * Format (from decompiled original app):
   *   Byte 0: Year (YY, offset from 2000)
   *   Byte 1: Month (1-12)
   *   Byte 2: Day (1-31)
   *   Byte 3: Hour (0-23)
   *   Byte 4: Minute (0-59)
   *   Byte 5: Glucose value high byte (big-endian)
   *   Byte 6: Glucose value low byte
   *   Byte 7: Flags
   *     Bit 1 (&0x02): Post-meal
   *     Bit 4 (&0x10): Pre-meal
   *     Bit 5 (&0x20): Fasting
   *     Bit 6 (&0x40): Control solution
   */
  _parseMeasurement(data, offset) {
    if (offset + 8 > data.length) return null;

    const year   = data[offset + 0] & 0xFF;
    const month  = data[offset + 1] & 0xFF;
    const day    = data[offset + 2] & 0xFF;
    const hour   = data[offset + 3] & 0xFF;
    const minute = data[offset + 4] & 0xFF;
    const glucose = ((data[offset + 5] & 0xFF) << 8) | (data[offset + 6] & 0xFF);
    const flags  = data[offset + 7] & 0xFF;

    // Skip empty/zero records
    if (year === 0 && month === 0 && day === 0 && glucose === 0) {
      return null;
    }

    // Decode meal tag
    let mealTag = 'none';
    if (flags & 0x02) mealTag = 'post-meal';
    else if (flags & 0x10) mealTag = 'pre-meal';
    else if (flags & 0x20) mealTag = 'fasting';

    let timestamp = null;
    try {
      if (year <= 99 && month >= 1 && month <= 12 &&
          day >= 1 && day <= 31 && hour <= 23 && minute <= 59) {
        timestamp = new Date(2000 + year, month - 1, day, hour, minute);
      }
    } catch (e) { /* ignore */ }

    return {
      year: 2000 + year,
      month,
      day,
      hour,
      minute,
      glucose,
      flags,
      mealTag,
      timestamp: timestamp ? timestamp.toISOString() : null,
      raw: this._bytesToHex(Array.from(data.slice(offset, offset + 8))),
    };
  }

  // ═══════════════════════════════════════════════════════════════════
  // Utility Methods
  // ═══════════════════════════════════════════════════════════════════

  _bytesToHex(bytes) {
    if (!bytes || bytes.length === 0) return '';
    return Array.from(bytes)
      .map(b => (b & 0xFF).toString(16).padStart(2, '0'))
      .join(' ');
  }

  _delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async cleanup() {
    try {
      await NfcManager.cancelTechnologyRequest();
    } catch (e) {
      // ignore
    }
  }
}

export default new NfcReader();
