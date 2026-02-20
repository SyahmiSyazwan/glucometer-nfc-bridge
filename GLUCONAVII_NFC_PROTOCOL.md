# GlucoNavii NFC Protocol — Reverse-Engineering Reference

> **Source**: Decompiled from the original SD Biosensor app (`com.sdbio`)  
> **Decompiler**: jadx 1.5.1  
> **Key file**: `ContainerFragmentActivity.java`  
> **Date**: February 2026

---

## Table of Contents

1. [Overview](#1-overview)
2. [Tag Detection & Tech Selection](#2-tag-detection--tech-selection)
3. [Hardcoded IDm Values](#3-hardcoded-idm-values)
4. [Service Code](#4-service-code)
5. [NfcF Path (FeliCa)](#5-nfcf-path-felica)
   - [Device Info Read](#51-device-info-read-2-blocks)
   - [Measurement Batch Read](#52-measurement-batch-read-12-blocks)
   - [Time Set (Write)](#53-time-set-write)
6. [NfcA Path (ISO 14443-3A)](#6-nfca-path-iso-14443-3a)
   - [Clear Command](#61-clear-command)
   - [Device Info Read](#62-device-info-read-2-blocks)
   - [Measurement Batch Read](#63-measurement-batch-read-3-blocks)
   - [Time Set (Write)](#64-time-set-write)
7. [Measurement Data Format (8 bytes)](#7-measurement-data-format-8-bytes)
8. [Flags / Meal Tag Decoding](#8-flags--meal-tag-decoding)
9. [Device ID Extraction](#9-device-id-extraction)
10. [Measurement Count](#10-measurement-count)
11. [Block List Format (Proprietary)](#11-block-list-format-proprietary)
12. [Time Array Format](#12-time-array-format)
13. [Full Flow Pseudocode](#13-full-flow-pseudocode)
14. [Quick-Reference Byte Cheat Sheet](#14-quick-reference-byte-cheat-sheet)

---

## 1. Overview

The SD Biosensor **GlucoNavii NFC** glucometer communicates over NFC using a **proprietary protocol** layered on top of FeliCa (NFC-F). The device also supports NFC-A (ISO 14443-3A) via a transparent command wrapper.

**Key differences from standard FeliCa:**
- Uses **hardcoded IDm** bytes (not the tag's actual NFCID2)
- Uses a **proprietary block-list format** (not standard FeliCa 2-byte or 3-byte block list elements)
- NfcA commands are **wrapped** with header `0xB3` and trailer `0xAA`
- Service code is always `{0x00, 0x0B}` (not little-endian like standard FeliCa)

---

## 2. Tag Detection & Tech Selection

When a tag is detected (`TECH_DISCOVERED` intent), the original app:

```java
// 1. Get the tag
Tag mTag = intent.getParcelableExtra("android.nfc.extra.TAG");

// 2. Check tech list for NfcA
boolean isNfcA = false;
for (String tech : mTag.getTechList()) {
    if (tech.equals("android.nfc.tech.NfcA")) {
        isNfcA = true;
    }
}

// 3. Get UID (for logging only, NOT used in commands)
byte[] uid = mTag.getId();

// 4. Route to the correct handler
if (isNfcA) {
    getGlucometerDataByDTag();   // NfcA path (preferred)
} else {
    getGlucometerData();          // NfcF path (fallback)
}
```

**Important**: The UID from `mTag.getId()` is only used for logging. All transceive commands use **hardcoded IDm values**.

---

## 3. Hardcoded IDm Values

The original app does **NOT** use the actual tag ID in transceive commands. Instead, it uses hardcoded byte sequences:

| Path | IDm Bytes (decimal)              | IDm Bytes (hex)          |
|------|----------------------------------|--------------------------|
| NfcF | `3, -2, 17, 34, 51, 68, 85, 102` | `03 FE 11 22 33 44 55 66` |
| NfcA | `67, 16, 17, 34, 51, 68, 85, 102` | `43 10 11 22 33 44 55 66` |

> Java signed bytes: `-2` = `0xFE`, `-77` = `0xB3`, `-76` = `0xB4`, `-86` = `0xAA`

---

## 4. Service Code

Always the same in every command:

```
{0x00, 0x0B}
```

This is **not** standard FeliCa little-endian. The original app sends `0x00` first, then `0x0B`.

---

## 5. NfcF Path (FeliCa)

Uses `NfcF.get(mTag)` → `nfc.connect()` → `nfc.transceive(...)` → `nfc.close()`.

**NfcF.transceive() is raw**: The byte array you pass IS the complete frame sent over the air. The **length byte is included** as the first byte of every command.

### 5.1. Device Info Read (2 blocks)

**Purpose**: Read device header (measurement count + device serial).

**Command** (18 bytes):

```
Decimal: {18, 6, 3, -2, 17, 34, 51, 68, 85, 102, 1, 0, 11, 2, 6, 2, 16, 64}
Hex:      12  06 03  FE  11  22  33  44  55   66  01 00  0B 02 06 02  10  40
```

| Offset | Byte(s)  | Meaning                                    |
|--------|----------|--------------------------------------------|
| 0      | `0x12`   | Length (18 bytes total)                     |
| 1      | `0x06`   | Command: Read Without Encryption            |
| 2–9    | `03 FE 11 22 33 44 55 66` | IDm (hardcoded)          |
| 10     | `0x01`   | Number of services: 1                       |
| 11–12  | `0x00 0x0B` | Service code                             |
| 13     | `0x02`   | Number of blocks: 2                         |
| 14–17  | `0x06 0x02 0x10 0x40` | Block list (proprietary, see §11) |

**Response** (45+ bytes):

```
[len] [0x07] [IDm(8)] [SF1] [SF2] [numBlocks] [Block0(16)] [Block1(16)]
```

| Offset | Meaning                                                |
|--------|--------------------------------------------------------|
| 0      | Length byte                                             |
| 1      | Response code `0x07`                                    |
| 2–9    | IDm echo                                                |
| 10     | Status Flag 1 (`0x00` = OK)                             |
| 11     | Status Flag 2 (`0x00` = OK)                             |
| 12     | Number of blocks returned                               |
| 13–28  | **Block 0** (16 bytes) — device header                  |
| 29–44  | **Block 1** (16 bytes) — device serial / DEVICE_ID      |

**Block 0 contains**:
- Bytes 7–8 (response offset 20–21): **Measurement count** (big-endian uint16)

**Block 1 contains**:
- All 16 bytes (response offset 29–44): **DEVICE_ID** (used as serial number)

---

### 5.2. Measurement Batch Read (12 blocks)

**Purpose**: Read up to 24 measurements per batch (each measurement = 8 bytes, 12 blocks × 16 bytes = 192 bytes = 24 measurements).

**Command** (20 bytes):

```
Decimal: {20, 6, 3, -2, 17, 34, 51, 68, 85, 102, 1, 0, 11, 12, 6, 12, startHi, startLo, endHi, endLo}
Hex:      14  06 03  FE  11  22  33  44  55   66  01 00  0B  0C 06  0C  ...      ...     ...    ...
```

| Offset | Byte(s)  | Meaning                                          |
|--------|----------|--------------------------------------------------|
| 0      | `0x14`   | Length (20 bytes total)                           |
| 1      | `0x06`   | Command: Read Without Encryption                  |
| 2–9    | IDm      | Hardcoded: `03 FE 11 22 33 44 55 66`             |
| 10     | `0x01`   | Number of services: 1                             |
| 11–12  | `0x00 0x0B` | Service code                                   |
| 13     | `0x0C`   | Number of blocks: 12                              |
| 14–15  | `0x06 0x0C` | Block list header (proprietary)                |
| 16–17  | `startHi, startLo` | Start record address (big-endian)        |
| 18–19  | `endHi, endLo` | End record address (big-endian)              |

**Batching logic**:

```
measPerBatch = 24
totalBatches = ceil(measureCount / 24)

For batch i (0-indexed):
  startRec = 1 + (i * 24)      // 1-based
  endRec   = startRec + 24      // (or startRec + remainder for last batch)
```

**Response parsing**:

Measurement data starts at **response offset 13** (after length(1) + respCode(1) + IDm(8) + SF1(1) + SF2(1) + numBlocks(1)).

Each measurement is 8 bytes:
```
offset = 13 + (i * 8)   // for measurement i within the batch
```

---

### 5.3. Time Set (Write)

**Purpose**: Sync the glucometer's clock. Sent after all measurements are read.

**Command** (48 bytes):

```
Decimal: {48, 8, 3, -2, 17, 34, 51, 68, 85, 102, 1, 0, 11, 2, 8, 2, 65, 0, 
          timeArray[0], timeArray[1], timeArray[2], timeArray[3], timeArray[4],
          0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0}
```

| Offset | Meaning                                   |
|--------|-------------------------------------------|
| 0      | `0x30` (48) — Length                       |
| 1      | `0x08` — Write Without Encryption command  |
| 2–9    | IDm (hardcoded NfcF)                       |
| 10     | `0x01` — Number of services: 1             |
| 11–12  | `0x00 0x0B` — Service code                 |
| 13     | `0x02` — Number of blocks: 2              |
| 14–17  | `0x08 0x02 0x41 0x00` — Block list         |
| 18–22  | `timeArray[0..4]` — Time bytes (see §12)   |
| 23–47  | Zero padding                               |

---

## 6. NfcA Path (ISO 14443-3A)

Uses `NfcA.get(mTag)` → `nfcA.connect()` → `nfcA.transceive(...)` → `nfcA.close()`.

NfcA commands wrap the FeliCa payload in a proprietary framing:

```
[0xB3] [remaining_length] [... FeliCa payload ...] [0xAA]
```

Where `remaining_length` = FeliCa payload length + 2 (counts the length byte itself + the `0xAA` trailer).

### 6.1. Clear Command

**Must be sent first** before any read/write.

```
Hex: B4 FF
```

**Expected response**: First byte should be `0x1A` or `0x88` (either means OK to proceed).

---

### 6.2. Device Info Read (2 blocks)

**Command** (20 bytes):

```
Decimal: {-77, 19, 6, 67, 16, 17, 34, 51, 68, 85, 102, 1, 0, 11, 2, 6, 2, 16, 64, -86}
Hex:      B3   13  06  43  10  11  22  33  44  55   66  01 00  0B 02 06 02  10  40  AA
```

Breakdown:

| Offset | Byte     | Meaning                                           |
|--------|----------|---------------------------------------------------|
| 0      | `0xB3`   | NfcA wrapper header                                |
| 1      | `0x13`   | Remaining length (19 bytes: payload + len + trailer)|
| 2      | `0x06`   | Read Without Encryption                            |
| 3–10   | `43 10 11 22 33 44 55 66` | IDm (NfcA hardcoded)          |
| 11     | `0x01`   | Number of services: 1                              |
| 12–13  | `0x00 0x0B` | Service code                                    |
| 14     | `0x02`   | Number of blocks: 2                                |
| 15–18  | `0x06 0x02 0x10 0x40` | Block list (proprietary)        |
| 19     | `0xAA`   | NfcA wrapper trailer                               |

**Response format**:

```
[status(1)] [len(1)] [0x07(1)] [IDm(8)] [SF1(1)] [SF2(1)] [numBlocks(1)] [Block0(16)] [Block1(16)]
```

| Offset | Meaning                                                     |
|--------|-------------------------------------------------------------|
| 0–1    | NfcA framing (status + length)                              |
| 2      | Response code `0x07`                                        |
| 3–10   | IDm echo                                                    |
| 11     | Status Flag 1                                               |
| 12     | Status Flag 2                                               |
| 13     | Number of blocks                                            |
| 14–29  | Block 0 (16 bytes) — device header                          |
| 30–45  | Block 1 (16 bytes) — DEVICE_ID                              |

**Measurement count** at response offsets 21–22 (Block 0 bytes 7–8, big-endian).

**DEVICE_ID** at response offsets 30–45 (Block 1, full 16 bytes).

---

### 6.3. Measurement Batch Read (3 blocks)

**6 measurements per batch** (3 blocks × 16 bytes = 48 bytes = 6 × 8 bytes).

**Command** (22 bytes):

```
Decimal: {-77, 21, 6, 67, 16, 17, 34, 51, 68, 85, 102, 1, 0, 11, 3, 6, 2, startHi, startLo, endHi, endLo, -86}
Hex:      B3   15  06  43  10  11  22  33  44  55   66  01 00  0B 03 06 02 ...      ...     ...    ...     AA
```

| Offset | Meaning                                         |
|--------|-------------------------------------------------|
| 0      | `0xB3` — NfcA header                             |
| 1      | `0x15` (21) — Remaining length                   |
| 2      | `0x06` — Read Without Encryption                 |
| 3–10   | IDm (NfcA hardcoded)                             |
| 11     | `0x01` — Number of services                      |
| 12–13  | `0x00 0x0B` — Service code                       |
| 14     | `0x03` — Number of blocks: 3                     |
| 15–16  | `0x06 0x02` — Block list header                  |
| 17–18  | `startHi, startLo` — Start record (big-endian)   |
| 19–20  | `endHi, endLo` — End record (big-endian)          |
| 21     | `0xAA` — NfcA trailer                             |

**Batching logic**:

```
measPerBatch = 6
totalBatches = ceil(measureCount / 6)

For batch i (0-indexed):
  startRec = 1 + (i * 6)
  endRec   = 6 + (i * 6)       // or (startRec + remainder) for last batch
```

**Response parsing** — measurements start at **offset 14**:

```
offset = 14 + (i * 8)   // for measurement i within the batch
```

The original app sleeps **100ms** between batch reads (`Thread.sleep(100)`).

---

### 6.4. Time Set (Write)

**Command** (52 bytes):

```
Decimal: {-77, 51, 8, 67, 16, 17, 34, 51, 68, 85, 102, 1, 0, 11, 2, 8, 2, 65, 0,
          timeArray[0], timeArray[1], timeArray[2], timeArray[3], timeArray[4],
          0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, -86}
Hex:      B3  33  08  43  10 ...                                                              AA
```

| Offset  | Meaning                                          |
|---------|--------------------------------------------------|
| 0       | `0xB3` — NfcA header                              |
| 1       | `0x33` (51) — Remaining length                    |
| 2       | `0x08` — Write Without Encryption                 |
| 3–10    | IDm (NfcA hardcoded)                              |
| 11      | `0x01` — Number of services                       |
| 12–13   | `0x00 0x0B` — Service code                        |
| 14      | `0x02` — Number of blocks: 2                     |
| 15–18   | `0x08 0x02 0x41 0x00` — Block list                |
| 19–23   | Time bytes                                        |
| 24–50   | Zero padding                                      |
| 51      | `0xAA` — NfcA trailer                              |

---

## 7. Measurement Data Format (8 bytes)

Each glucose measurement is exactly **8 bytes**, packed consecutively in the response data:

| Byte | Field             | Range / Type             | Example            |
|------|-------------------|--------------------------|--------------------|
| 0    | **Year**          | `0–99` (offset from 2000)| `25` → 2025        |
| 1    | **Month**         | `1–12`                   | `12` → December    |
| 2    | **Day**           | `1–31`                   | `15`               |
| 3    | **Hour**          | `0–23`                   | `14`               |
| 4    | **Minute**        | `0–59`                   | `30`               |
| 5    | **Glucose (hi)**  | Big-endian uint16        | `0x00`             |
| 6    | **Glucose (lo)**  |                          | `0x6E` → 110 mg/dL|
| 7    | **Flags**         | Bitfield (see §8)         | `0x02`             |

**Glucose value** = `(byte5 << 8) | byte6` in mg/dL.

Verified from the decompiled code:
```java
// transceive2[offset+5] and transceive2[offset+6] combined:
int bloodSugar = NfcUtils.bytesToInt(new byte[]{0, 0, transceive2[i12 + 5], transceive2[i12 + 6]}, 0);
```

---

## 8. Flags / Meal Tag Decoding

The flags byte (byte 7) is a bitfield:

| Bit  | Mask    | Meaning          |
|------|---------|------------------|
| 1    | `0x02`  | Post-meal        |
| 4    | `0x10`  | Pre-meal         |
| 5    | `0x20`  | Fasting          |
| 6    | `0x40`  | Control solution  |

From the decompiled code:

```java
boolean isPostMeal      = (flags & 0x02) > 0;
boolean isPreMeal       = (flags & 0x10) > 0;
boolean isFasting       = (flags & 0x20) > 0;
boolean isControlSol    = (flags & 0x40) > 0;  // NfcA path only

// If none of the above are set → "no tag" / general
```

---

## 9. Device ID Extraction

**NfcF path**: Device ID is the hex string of response bytes 29–44 (Block 1, 16 bytes):  
```java
DEVICE_ID = NfcUtils.byteArrayToHex(transceive).substring(52).toUpperCase();
// substring(52) = starting after byte 26 in hex representation (2 chars per byte)
// This equates to response[26..end], but actually they read Block1 at offset 29-44
```

**NfcA path**: Device ID is extracted from response bytes 30–45 (Block 1, 16 bytes):  
```java
byte[] deviceIdBytes = new byte[16];
System.arraycopy(transceive2, 30, deviceIdBytes, 0, 16);
DEVICE_ID = NfcUtils.byteArrayToHex(deviceIdBytes).toUpperCase();
```

---

## 10. Measurement Count

The measurement count is a **big-endian uint16** located in **Block 0, bytes 7–8**.

**NfcF response offsets**: `transceive[20]` and `transceive[21]` (after length byte)  
**NfcA response offsets**: `transceive2[21]` and `transceive2[22]` (after NfcA framing)

```java
// NfcF:
int measureCount = NfcUtils.bytesToInt(new byte[]{0, 0, transceive[20], transceive[21]}, 0);

// NfcA:
int measureCount = NfcUtils.bytesToInt(new byte[]{0, 0, transceive2[21], transceive2[22]}, 0);
```

---

## 11. Block List Format (Proprietary)

The block list in GlucoNavii commands does **NOT** follow the standard FeliCa block list element format (`0x80 | blockNum`). Instead:

### Device Info (2 blocks):
```
{0x06, 0x02, 0x10, 0x40}
```
- `0x06`: Block list type/identifier
- `0x02`: Number of blocks (or block-list entries)
- `0x10`: Block address 1 (= 16 decimal)
- `0x40`: Block address 2 (= 64 decimal)

### NfcF Measurement Batch (12 blocks):
```
{0x06, 0x0C, startHi, startLo, endHi, endLo}
```
- `0x06`: Block list type/identifier
- `0x0C`: 12 (number of blocks)
- `startHi, startLo`: Start record number (big-endian)
- `endHi, endLo`: End record number (big-endian)

### NfcA Measurement Batch (3 blocks):
```
{0x06, 0x02, startHi, startLo, endHi, endLo}
```
- `0x06`: Block list type/identifier
- `0x02`: 2 (block list entries — 2 addresses for range)
- `startHi, startLo`: Start record number (big-endian)
- `endHi, endLo`: End record number (big-endian)

---

## 12. Time Array Format

The time is encoded as 5 bytes from the current time formatted as `"yyMMddHHmm"`:

```java
String format = new SimpleDateFormat("yyMMddHHmm").format(System.currentTimeMillis());
byte[] timeArray = {
    Byte.parseByte(format.substring(0, 2)),   // Year  (e.g. 26)
    Byte.parseByte(format.substring(2, 4)),   // Month (e.g. 2)
    Byte.parseByte(format.substring(4, 6)),   // Day   (e.g. 19)
    Byte.parseByte(format.substring(6, 8)),   // Hour  (e.g. 14)
    Byte.parseByte(format.substring(8))       // Minute(e.g. 30)
};
```

**Note**: These are **decimal-parsed** substrings, NOT BCD. For `2026-02-19 14:30`:
```
timeArray = {26, 2, 19, 14, 30}
```

---

## 13. Full Flow Pseudocode

### NfcA Flow (preferred):
```
1. Detect tag → check getTechList() for NfcA
2. nfcA = NfcA.get(tag)
3. nfcA.connect()
4. CLEAR:       nfcA.transceive([0xB4, 0xFF])
                → expect response starting with 0x1A or 0x88
5. DEVICE INFO: nfcA.transceive([0xB3, 0x13, 0x06, IDm_A..., 0x01, 0x00, 0x0B,
                                  0x02, 0x06, 0x02, 0x10, 0x40, 0xAA])
                → extract measureCount from resp[21..22]
                → extract DEVICE_ID from resp[30..45]
6. CHECK TIME:  If device clock differs > 60 seconds from phone,
                send TIME SET command to fix it.
7. READ LOOP:   For each batch of 6 measurements:
                nfcA.transceive([0xB3, 0x15, 0x06, IDm_A..., 0x01, 0x00, 0x0B,
                                  0x03, 0x06, 0x02, startHi, startLo, endHi, endLo, 0xAA])
                → parse measurements starting at resp[14], each 8 bytes
                → sleep(100ms) between batches
8. TIME SET:    nfcA.transceive([0xB3, 0x33, 0x08, IDm_A..., 0x01, 0x00, 0x0B,
                                  0x02, 0x08, 0x02, 0x41, 0x00, time[5], padding[25], 0xAA])
9. nfcA.close()
```

### NfcF Flow (fallback):
```
1. Detect tag → NfcA not in getTechList()
2. nfcF = NfcF.get(tag)
3. nfcF.connect()
4. DEVICE INFO: nfcF.transceive([0x12, 0x06, IDm_F..., 0x01, 0x00, 0x0B,
                                  0x02, 0x06, 0x02, 0x10, 0x40])
                → extract measureCount from resp[20..21]
                → extract DEVICE_ID from resp[29..44]
5. READ LOOP:   For each batch of 24 measurements:
                nfcF.transceive([0x14, 0x06, IDm_F..., 0x01, 0x00, 0x0B,
                                  0x0C, 0x06, 0x0C, startHi, startLo, endHi, endLo])
                → parse measurements starting at resp[13], each 8 bytes
6. TIME SET:    nfcF.transceive([0x30, 0x08, IDm_F..., 0x01, 0x00, 0x0B,
                                  0x02, 0x08, 0x02, 0x41, 0x00, time[5], padding[25]])
7. nfcF.close()
```

---

## 14. Quick-Reference Byte Cheat Sheet

### Signed Java Byte ↔ Unsigned Hex

| Decimal (signed) | Hex   | Meaning in protocol |
|-------------------|-------|---------------------|
| `-77`             | `0xB3` | NfcA command header |
| `-86`             | `0xAA` | NfcA command trailer |
| `-76`             | `0xB4` | NfcA clear command   |
| `-2`              | `0xFE` | IDm byte 2 (NfcF)   |
| `48`              | `0x30` | NfcF write cmd length |
| `6`               | `0x06` | Read Without Encryption |
| `8`               | `0x08` | Write Without Encryption |
| `3`               | `0x03` | IDm byte 1 (NfcF)   |
| `67`              | `0x43` | IDm byte 1 (NfcA)   |
| `16`              | `0x10` | IDm byte 2 (NfcA)   |

### Constant Byte Sequences

| Name              | Hex Bytes                          |
|-------------------|------------------------------------|
| NfcF IDm          | `03 FE 11 22 33 44 55 66`         |
| NfcA IDm          | `43 10 11 22 33 44 55 66`         |
| Service Code      | `00 0B`                            |
| DevInfo Block List | `06 02 10 40`                     |
| NfcA Clear        | `B4 FF`                            |
| Write Block List  | `08 02 41 00`                      |

---

## Notes

- The original app checks device registration status and may skip reading if the device is unknown.
- Time sync only happens if the glucometer's clock differs from the phone's by more than 60 seconds.
- The NfcA path uses `Thread.sleep(100)` between measurement batch reads.
- Response offsets differ between NfcA and NfcF due to the NfcA wrapper adding 2 bytes at the start.
- The `Framer.STDERR_FRAME_PREFIX` constant in decompiled code resolves to `0x30` (48 decimal) — this is the NfcF write command length.
