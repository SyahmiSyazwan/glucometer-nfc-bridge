# Glucometer NFC Bridge App

> **Empowering users with direct access to their own glucose data.**

An open-source Android app that reads glucose data from the **SD Biosensor GlucoNavii NFC** glucometer using FeliCa/NFC-F protocol and serves it via a local HTTP bridge — giving individuals more control over their diabetes management data.

---

## ⚠️ Disclaimer

**This software is provided strictly for research and educational purposes only.**

- This app is **NOT** a certified medical device and must **NOT** be used for clinical decision-making.
- Do **NOT** rely on this app for medical diagnosis, treatment, or monitoring decisions.
- Always consult a qualified healthcare professional for any medical decisions.
- The authors and contributors assume **no liability** for any consequences arising from the use of this software.
- Use at your own risk. Glucose data read by this app has not been validated against laboratory standards.

---

## Why This App Exists

Most web browsers only support **Web NFC (NDEF)**. The GlucoNavii NFC stores glucose data in **raw FeliCa memory blocks** which require **NFC-F (low-level I/O)** — not supported by Web NFC.

This bridge app uses `react-native-nfc-manager` with `NfcTech.NfcF` to access the raw FeliCa blocks, then serves the parsed data on `http://127.0.0.1:48200` for any consuming application to read.

**The goal**: Give people with diabetes (and researchers studying diabetes management) direct, open access to the raw glucose data stored on their own devices — without being locked into a single proprietary ecosystem.

## Architecture

```
┌──────────────────────┐     NFC-F      ┌──────────────────────┐
│  GlucoNavii NFC      │◄──────────────►│  Glucometer NFC      │
│  (FeliCa Lite-S)     │   (NfcTech.    │  Bridge App          │
└──────────────────────┘    NfcF)       │  (Android)           │
                                        │                      │
                                        │  HTTP Server :48200  │
                                        └──────────┬───────────┘
                                                   │ HTTP
                                                   │ localhost
                                        ┌──────────┴───────────┐
                                        │  Any Web App /       │
                                        │  Consumer            │
                                        │  (Chrome Browser)    │
                                        └──────────────────────┘
```

## Setup

### Prerequisites
- Node.js 18+
- React Native CLI (`npm install -g react-native`)
- Android Studio with SDK 31+
- Android device with NFC support

### Initialize the Project

```bash
# Create the React Native project
npx react-native@0.73.6 init GlucometerNFCBridge --version 0.73.6

# Copy the source files into the project
cp -r src/ GlucometerNFCBridge/src/
cp App.js GlucometerNFCBridge/App.js
cp index.js GlucometerNFCBridge/index.js

# Install dependencies
cd GlucometerNFCBridge
npm install react-native-nfc-manager@3.17.2
npm install react-native-tcp-socket@6.2.0
```

### Android Configuration

Add NFC permission to `android/app/src/main/AndroidManifest.xml`:

```xml
<manifest xmlns:android="http://schemas.android.com/apk/res/android">

    <!-- NFC Permission -->
    <uses-permission android:name="android.permission.NFC" />
    <uses-feature android:name="android.hardware.nfc" android:required="true" />

    <!-- Network for HTTP bridge (localhost only) -->
    <uses-permission android:name="android.permission.INTERNET" />

    <application
        ...
        android:usesCleartextTraffic="true">

        <activity
            ...>
            <!-- NFC Intent Filter for GlucoNavii detection -->
            <intent-filter>
                <action android:name="android.nfc.action.NDEF_DISCOVERED"/>
                <category android:name="android.intent.category.DEFAULT"/>
                <data android:mimeType="application/sdbi"/>
            </intent-filter>

            <intent-filter>
                <action android:name="android.nfc.action.TECH_DISCOVERED"/>
                <category android:name="android.intent.category.DEFAULT"/>
            </intent-filter>

            <meta-data
                android:name="android.nfc.action.TECH_DISCOVERED"
                android:resource="@xml/nfc_tech_filter"/>
        </activity>
    </application>
</manifest>
```

Create `android/app/src/main/res/xml/nfc_tech_filter.xml`:

```xml
<?xml version="1.0" encoding="utf-8"?>
<resources xmlns:xliff="urn:oasis:names:tc:xliff:document:1.2">
    <tech-list>
        <tech>android.nfc.tech.NfcF</tech>
    </tech-list>
    <tech-list>
        <tech>android.nfc.tech.Ndef</tech>
    </tech-list>
</resources>
```

Ensure `compileSdkVersion` is 31+ in `android/build.gradle`:

```gradle
buildscript {
    ext {
        compileSdkVersion = 34
        targetSdkVersion = 34
        minSdkVersion = 23
    }
}
```

### Build & Run

```bash
# Start Metro bundler
npx react-native start

# In another terminal, build and install on device
npx react-native run-android
```

## Usage

1. **Open the Glucometer NFC Bridge app** on your Android device
2. Verify NFC status shows "NFC Ready" (green)
3. Verify Bridge Server shows "Running" on port 48200
4. **Tap "Scan GlucoNavii NFC"** and hold the glucometer near the back of your phone
5. Wait for blocks to be read and parsed
6. **Open your web app** in Chrome on the same device
7. Have the web app fetch from `http://127.0.0.1:48200/api/glucometer/read`

## API Endpoints

### `GET /api/glucometer/ping`

Check if the bridge app is running.

**Response:**
```json
{
  "status": "ok",
  "version": "1.0.0",
  "device": "SD Biosensor GlucoNavii NFC",
  "app": "Glucometer NFC Bridge",
  "timestamp": "2025-01-15T10:30:00.000Z"
}
```

### `GET /api/glucometer/read`

Get glucose readings from the last NFC scan.

**Response (with data):**
```json
{
  "success": true,
  "readings": [
    {
      "value": 105,
      "unit": "mg/dL",
      "event": 1,
      "timestamp": "2025-01-15T07:30:00.000Z",
      "classification": "Normal"
    }
  ],
  "deviceInfo": {
    "serialNumber": "39:02:00:00:28:fe:0e",
    "idm": "39 02 00 00 28 fe 0e xx",
    "model": "GlucoNavii NFC",
    "manufacturer": "SD Biosensor",
    "totalBlocks": 14
  },
  "totalReadings": 1
}
```

**Response (no data):**
```json
{
  "success": false,
  "error": "No readings available. Please scan the GlucoNavii device first.",
  "readings": [],
  "deviceInfo": null
}
```

## FeliCa Protocol Notes

The GlucoNavii NFC uses FeliCa Lite-S (NFC-F / ISO 18092):

- **Polling**: Handled automatically by `NfcTech.NfcF`
- **Read Without Encryption (0x06)**: Used to read memory blocks
  - Service code: `0x000B` (Read-Only) or `0x0009` (Read-Write)
  - Block size: 16 bytes
  - FeliCa Lite-S: up to 14 blocks (0–13)
- **IDm**: 8-byte unique identifier (= NFC serial number)
- **PMm**: 8-byte manufacturing parameter

### Data Format (Proprietary)

The exact memory layout is proprietary to SD Biosensor. The parser uses heuristic analysis:

1. **Strategy 1**: Look for `SDBI` header (0x53 0x44 0x42 0x49) in block 0
2. **Strategy 2**: Try fixed 8-byte records (value + event + timestamp)
3. **Strategy 3**: Scan for plausible glucose values (10–600 mg/dL range)
4. **Strategy 4**: Return raw blocks for manual analysis

### Improving the Parser

When you scan a real device, enable the Debug panel in the app to see raw block data. Share the hex dumps via GitHub Issues to help refine the parser. The raw blocks are also returned in the API response (`raw` field) for analysis.

## Supported Device

**SD Biosensor GlucoNavii NFC** ONLY.

- NDEF MIME type: `application/sdbi`
- NFC technology: FeliCa / NFC-F (ISO 18092)
- Memory: up to 500 glucose tests
- Range: 10–600 mg/dL
- Serial number format: `39:02:00:00:XX:XX:XX`

## Contributing

Contributions are welcome! This is an open-source research project aimed at giving users more control over their diabetes device data.

- **Bug reports & feature requests**: Open a GitHub Issue
- **Protocol analysis**: If you have a GlucoNavii NFC device, scan it and share the raw hex block data to help improve the parser
- **Code contributions**: Fork the repo, make your changes, and submit a Pull Request

Please ensure any contributions align with the research and educational purpose of this project.

## Tech Stack

- React Native 0.73.6
- react-native-nfc-manager 3.17.2 (NfcTech.NfcF on Android)
- react-native-tcp-socket 6.2.0 (local HTTP server)

## License

This work is licensed under the [Creative Commons Attribution 4.0 International License (CC BY 4.0)](https://creativecommons.org/licenses/by/4.0/).

You are free to:
- **Share** — copy and redistribute the material in any medium or format
- **Adapt** — remix, transform, and build upon the material for any purpose

Under the following terms:
- **Attribution** — You must give appropriate credit and indicate if changes were made

See the [LICENSE](LICENSE) file for the full license text.
